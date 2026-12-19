/**
 * The mutation crew: wires the plan, the durable providers, the item workflow and the coordinator together.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createAgentProvider, providerSupportsTools, selectProviderKind } from "../agents/provider-factory.js";
import { AUDITOR_AGENT_ID, AUDITOR_FINAL_SCHEMA, auditorModel as configuredAuditorModel } from "../agents/auditor.js";
import { createDurableProvider, reconcileModelCalls } from "../agents/durable-provider.js";
import { MAX_AGENT_MODEL_CALLS } from "../agents/run-agent.js";
import { TRIAGER_AGENT_ID, TRIAGER_FINAL_SCHEMA, triagerModel as configuredTriagerModel } from "../agents/triager.js";
import { admissionRefusal, admissionThresholdUsd, decideLimit, finishReserveFromEnv, overshootNote } from "../cost/budget.js";
import { CostLedger } from "../cost/ledger.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import type { LogFields } from "../log/jsonl.js";
import type { PitMutation } from "../pit/parse.js";
import { buildCorpus, createGitReader } from "../sources/corpus.js";
import { runDockerCommand, runPhase as realRunPhase, type PhaseResult, type RunPhaseInput } from "../verify/docker.js";
import { createGitSource, type VerifierGit } from "../verify/verifier.js";
import type { SourceDoc } from "../contracts.js";
import { LEDGER_FILE, runCampaign, type CampaignItem, type CampaignSummary } from "../workflow/coordinator.js";
import { parseHold, type HoldAction, type HoldSpec } from "../workflow/hold.js";
import { WRITER_ROUND_RESERVE_USD, type TirionRunner } from "../writer/tirion-writer.js";
import { FRESH_BASELINE, readBaselineFile, runFreshBaseline } from "./baseline-step.js";
import { loadFixedInputs, resolveBaselineTestCount, type FixedInputs } from "./config.js";
import type { ClusterPayload, CrewDeps, CrewSettings, ProviderPair } from "./context.js";
import { removeCampaignContainers, type DockerCommand } from "./container-names.js";
import { checkTargetConfigPin, CREW_CONFIG_FILE, readCrewConfig } from "./crew-config.js";
import { CostRecorder } from "./costs.js";
import { CrewLog } from "./crew-log.js";
import { OutcomesStore } from "./outcomes.js";
import { buildPlan } from "./plan.js";
import { computeReport, type Report } from "./report.js";
import { crewRuntime } from "./workflow.js";

export const COST_FILE = "cost.sqlite";
export { CREW_CONFIG_FILE };

export interface CrewOptions {
  readonly campaign: string;
  readonly stateDir: string;
  readonly workRoot: string;
  readonly targetRepo: string;
  /** A name in the work root, or "fresh". */
  readonly baseline: string;
  readonly classes?: readonly string[];
  readonly cluster?: string | undefined;
  readonly limit?: number | undefined;
  readonly limitUsd: number;
  /** A file name inside config/ (default target.json); pinned to the campaign with its sha256 on the first start. */
  readonly targetConfig?: string | undefined;
  /** Allows a start with a higher limit than the one pinned to the campaign; recorded in the log. */
  readonly raiseLimit?: boolean;
  /** Retry failed items once at the end of the pass, then park them (default true). */
  readonly retryFailed?: boolean;
  /** What must stay available beyond the worst case of one item to admit it (default GRAVEYARD_FINISH_RESERVE_USD, else 1.00). */
  readonly finishReserveUsd?: number;
  readonly openingUsd?: number;
  readonly maxRounds?: number;
  readonly baselineTests?: number | undefined;
  readonly allowMissingReferences?: boolean;
  readonly hold?: string | undefined;
  /** Test seam: simulate a crash at the hold point by throwing. */
  readonly holdAction?: HoldAction | undefined;
  readonly out?: (line: string) => void;
  /** Hard cap of one Triager call, of the Auditor's call, and of one Writer round (USD). */
  readonly triageCallUsd?: number;
  readonly auditCallUsd?: number;
  readonly writerRoundUsd?: number;
  readonly writerTimeoutSeconds?: number;
  readonly leaseTtlMs?: number;
  // ---- seams for tests and drills ----
  readonly fixed?: FixedInputs;
  readonly runPhase?: (input: RunPhaseInput) => Promise<PhaseResult>;
  /** Test seam: the docker command used to remove this campaign's leftover containers. */
  readonly docker?: DockerCommand;
  readonly tirionRunner?: TirionRunner;
  readonly git?: VerifierGit;
  readonly corpus?: (className: string) => Promise<readonly SourceDoc[]>;
  readonly providers?: (itemId: string, env: ProviderEnv) => ProviderPair;
  readonly now?: () => Date;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly userSettingsPath?: string;
  readonly tirionPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** What a provider factory needs to be durable. */
export interface ProviderEnv {
  readonly store: OutcomesStore;
  readonly costs: CostRecorder;
  readonly log: (event: string, fields: LogFields) => void;
  readonly settings: CrewSettings;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const DEFAULT_TRIAGE_CALL_USD = 0.25;
export const DEFAULT_AUDIT_CALL_USD = 0.75;
export const DEFAULT_WRITER_ROUND_USD = WRITER_ROUND_RESERVE_USD;

/**
 * Worst case of one item: every Triager call up to the call ceiling at its own cap, the Auditor's one call at its cap,
 * and every Writer round at its cap.
 */
export function worstCaseItemUsd(
  s: Pick<CrewSettings, "triageCallUsd" | "auditCallUsd" | "writerRoundUsd" | "maxRounds"> & { readonly triagerTools?: boolean },
): number {
  return triagerCalls(s.triagerTools === true) * s.triageCallUsd + s.auditCallUsd + s.maxRounds * s.writerRoundUsd;
}

/** Most Triager calls of one item: with tools every turn up to the ceiling, without one answer; plus one correction turn. */
export function triagerCalls(withTools: boolean): number {
  return (withTools ? MAX_AGENT_MODEL_CALLS : 1) + 1;
}

function defaultProviders(itemId: string, env: ProviderEnv, extraEnv: NodeJS.ProcessEnv | undefined): ProviderPair {
  const s = env.settings;
  const schemas = { [TRIAGER_AGENT_ID]: TRIAGER_FINAL_SCHEMA, [AUDITOR_AGENT_ID]: AUDITOR_FINAL_SCHEMA };
  // One provider may serve both agents (same model): the cap is chosen per call by the agent it serves.
  const agentBudgetsUsd = { triager: s.triageCallUsd, auditor: s.auditCallUsd } as const;
  const make = (model: string): ReturnType<typeof createDurableProvider> =>
    createDurableProvider({
      createInner: (hooks) =>
        createAgentProvider({
          model,
          finalSchemas: schemas,
          maxBudgetUsd: Math.max(s.triageCallUsd, s.auditCallUsd),
          agentBudgetsUsd,
          onCost: hooks.onCost,
          reserve: hooks.reserve,
          item: itemId,
          ...(extraEnv === undefined ? {} : { env: extraEnv }),
        }),
      store: env.store,
      costs: env.costs,
      log: env.log,
      finalSchemas: schemas,
      item: itemId,
    });
  const triager = make(s.triagerModel);
  return { triager, auditor: s.auditorModel === s.triagerModel ? triager : make(s.auditorModel) };
}

function positiveUsd(value: number, flag: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} must be a positive number`);
  return value;
}

function resolveSettings(options: CrewOptions, fixed: FixedInputs): CrewSettings {
  const maxRounds = options.maxRounds ?? 3;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 3) throw new Error("--max-rounds must be 1, 2 or 3");
  return {
    campaignId: options.campaign,
    stateDir: options.stateDir,
    targetRepo: options.targetRepo,
    hooksDir: join(options.stateDir, "empty-git-hooks"),
    target: fixed.target,
    verifier: fixed.verifier,
    baselineTestCount: resolveBaselineTestCount(options.baselineTests, fixed.target.baseCommit),
    maxRounds,
    triagerModel: configuredTriagerModel(options.env ?? process.env),
    auditorModel: configuredAuditorModel(options.env ?? process.env),
    triagerTools: providerSupportsTools(selectProviderKind(options.env ?? process.env)),
    triageCallUsd: positiveUsd(options.triageCallUsd ?? DEFAULT_TRIAGE_CALL_USD, "--triage-call-usd"),
    auditCallUsd: positiveUsd(options.auditCallUsd ?? DEFAULT_AUDIT_CALL_USD, "--audit-call-usd"),
    writerRoundUsd: positiveUsd(options.writerRoundUsd ?? DEFAULT_WRITER_ROUND_USD, "--writer-round-usd"),
    writerTimeoutSeconds: options.writerTimeoutSeconds ?? 600,
  };
}

/** Builds each key once and shares the promise; a build that fails is dropped, so the next call builds it again. */
export function memoizeBuilds<T>(build: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    const known = cache.get(key);
    if (known !== undefined) return known;
    const built = build(key);
    cache.set(key, built);
    built.catch(() => {
      if (cache.get(key) === built) cache.delete(key);
    });
    return built;
  };
}

function corpusFor(options: CrewOptions, fixed: FixedInputs, settings: CrewSettings): (className: string) => Promise<readonly SourceDoc[]> {
  return memoizeBuilds(
    (className) =>
      buildCorpus({
        className,
        baseCommit: settings.target.baseCommit,
        git: createGitReader(settings.targetRepo, settings.target.baseCommit),
        workRoot: options.workRoot,
        config: fixed.sources,
        lock: fixed.lock,
        allowMissingReferences: options.allowMissingReferences === true,
      }).then((c) => c.docs),
  );
}

export interface CrewRun {
  readonly summary: CampaignSummary;
  readonly report: Report;
}

/** Runs (or resumes) a campaign. */
export async function runCrew(options: CrewOptions): Promise<CrewRun> {
  const fixed = options.fixed ?? loadFixedInputs(undefined, options.targetConfig);
  const settings = resolveSettings(options, fixed);
  const print = options.out ?? ((line: string) => console.log(line));
  mkdirSync(options.stateDir, { recursive: true });
  const processEnv = options.env ?? process.env;
  const pinned = readCrewConfig(options.stateDir);
  checkTargetConfigPin(pinned?.targetConfig ?? null, fixed.targetConfig, pinned !== undefined);
  const limit = decideLimit(pinned?.limitUsd ?? null, options.limitUsd, options.raiseLimit === true);
  const finishReserveUsd = options.finishReserveUsd ?? finishReserveFromEnv(processEnv);
  const holder: { log: CrewLog | undefined } = { log: undefined };
  const logFn = (event: string, fields: LogFields, item?: string): void => holder.log?.append(event, fields, item);
  const store = OutcomesStore.open(join(options.stateDir, LEDGER_FILE));
  let opened: CostLedger | undefined;
  try {
    // Opened inside the try so a failure here still closes the store (an open handle blocks cleanup on Windows).
    const costLedger = (opened = CostLedger.open(join(options.stateDir, COST_FILE), { limitUsd: limit.limitUsd }));
    if ((options.openingUsd ?? 0) > 0 && costLedger.summary().openingUsd === 0) {
      costLedger.recordOpening(`campaign-${options.campaign}`, options.openingUsd ?? 0, "spend before this campaign");
    }
    const costs = new CostRecorder(costLedger, store, logFn);
    let baselineMutations: readonly PitMutation[] = [];
    const providerEnv = (itemId: string): ProviderEnv => ({ store, costs, log: (e, f) => logFn(e, f, itemId), settings });
    const deps: CrewDeps = {
      settings,
      store,
      costs,
      get baselineMutations() {
        return baselineMutations;
      },
      corpus: options.corpus ?? corpusFor(options, fixed, settings),
      git: options.git ?? createGitSource(settings.targetRepo),
      runPhase: phaseRunner(options, logFn),
      tirionRunner: options.tirionRunner,
      tirionPath: options.tirionPath,
      userSettingsPath: options.userSettingsPath,
      env: options.env,
      providers: (itemId) =>
        options.providers === undefined ? defaultProviders(itemId, providerEnv(itemId), options.env) : options.providers(itemId, providerEnv(itemId)),
      now: options.now ?? (() => new Date()),
      isProcessAlive: options.isProcessAlive ?? isAlive,
      sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    };
    writeJsonAtomic(join(options.stateDir, CREW_CONFIG_FILE), {
      campaign: options.campaign,
      limitUsd: limit.limitUsd,
      startedAt: pinned?.startedAt ?? (options.now ?? (() => new Date()))().toISOString(),
      targetConfig: fixed.targetConfig,
      finishReserveUsd,
      openingUsd: options.openingUsd ?? 0,
      maxRounds: settings.maxRounds,
      triageCallUsd: settings.triageCallUsd,
      auditCallUsd: settings.auditCallUsd,
      writerRoundUsd: settings.writerRoundUsd,
      triagerModel: settings.triagerModel,
      auditorModel: settings.auditorModel,
    });
    const holdSpec: HoldSpec | undefined = options.hold === undefined ? undefined : parseHold(options.hold);
    const worstCase = worstCaseItemUsd(settings);
    const cleanup = (): Promise<void> => cleanContainers(options, logFn);
    const summary = await runCampaign({
      campaignId: options.campaign,
      items: [],
      stateDir: options.stateDir,
      runtime: crewRuntime(deps),
      onlyListed: true,
      ...(options.retryFailed === undefined ? {} : { retryFailed: options.retryFailed }),
      ...(holdSpec === undefined ? {} : { hold: holdSpec }),
      ...(options.holdAction === undefined ? {} : { holdAction: options.holdAction }),
      ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
      createLog: (path, logOptions) => {
        holder.log = new CrewLog(path, logOptions, print);
        return holder.log;
      },
      prepare: async (env) => {
        store.bindFence(env.fence);
        if (limit.raisedFrom !== null) {
          env.log.append("limit.raised", { from_usd: limit.raisedFrom, to_usd: limit.limitUsd, note: "the operator raised the campaign's pinned limit with --raise-limit" });
        }
        reconcileModelCalls(store, costs, (e, f) => logFn(e, f));
        await cleanup();
        const xml = options.baseline === FRESH_BASELINE ? await runFreshBaseline(env, deps) : readBaselineFile(options.workRoot, options.baseline);
        const plan = buildPlan(xml, options.campaign, { classes: options.classes ?? [], cluster: options.cluster, limit: options.limit });
        baselineMutations = plan.mutations;
        for (const p of plan.all) store.registerMutations(options.campaign, p.cluster.id, p.cluster.mutations);
        env.log.append("plan.built", {
          clusters: plan.all.length,
          selected: plan.selected.length,
          worst_case_item_usd: worstCase,
          finish_reserve_usd: finishReserveUsd,
          admission_needs_usd: admissionThresholdUsd({ worstCaseItemUsd: worstCase, finishReserveUsd }),
          limit_usd: limit.limitUsd,
          budget_note: overshootNote(costLedger.summary()),
        });
        return plan.selected.map<CampaignItem>((p) => ({ key: p.itemKey, payload: { kind: "cluster", cluster: p.cluster } satisfies ClusterPayload as unknown as CampaignItem["payload"] }));
      },
      admit: () => admissionRefusal({ remainingUsd: costs.remainingUsd(), worstCaseItemUsd: worstCase, finishReserveUsd }),
    });
    return { summary, report: reportOf(store, options.campaign, costLedger) };
  } finally {
    holder.log = undefined;
    try {
      store.close();
    } finally {
      opened?.close();
    }
  }
}

/** The container clean-up of this campaign: real docker unless a test seam replaces it. */
async function cleanContainers(options: CrewOptions, log: (event: string, fields: LogFields) => void, quiet = false): Promise<void> {
  const docker = options.docker ?? (options.runPhase === undefined ? dockerCommand : undefined);
  if (docker === undefined) return;
  const result = await removeCampaignContainers(options.campaign, docker);
  if (result.removed.length > 0) log("containers.removed", { count: result.removed.length, note: "containers of this campaign left by a dead run" });
  if (result.skipped !== null && !quiet) log("containers.cleanup_skipped", { reason: result.skipped });
}

const dockerCommand: DockerCommand = async (argv, timeoutMs) => {
  const run = await runDockerCommand(argv, timeoutMs);
  return { exitCode: run.exitCode, stdout: run.stdout.toString("utf8"), spawnError: run.spawnError };
};

/** The phase runner of the crew: leftovers of this campaign are removed before every container phase. */
function phaseRunner(options: CrewOptions, log: (event: string, fields: LogFields) => void): (input: RunPhaseInput) => Promise<PhaseResult> {
  const run = options.runPhase ?? ((input: RunPhaseInput) => realRunPhase(input));
  return async (input) => {
    await cleanContainers(options, log, true);
    return run(input);
  };
}

export function reportOf(store: OutcomesStore, campaign: string, costLedger: CostLedger | null): Report {
  const summary = costLedger?.summary();
  return computeReport({
    campaign,
    items: store.items(campaign),
    mutations: store.mutations(campaign),
    acceptedTests: store.acceptedTests(campaign),
    nonKillingTests: store.nonKillingTests(campaign),
    costsByAgent: store.costsByAgent(),
    stageTotals: store.stageTotals(campaign),
    openClusters: store.openClusterCount(campaign),
    budget:
      summary === undefined
        ? null
        : { limitUsd: summary.limitUsd, openingUsd: summary.openingUsd, spentUsd: summary.spentUsd, remainingUsd: summary.remainingUsd },
  });
}

export { renderMarkdown } from "./report.js";
export { BASELINE_ITEM_KEY } from "./baseline-step.js";
