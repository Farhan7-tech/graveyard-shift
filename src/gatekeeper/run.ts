/**
 * `crew gatekeeper`: publishes the crew's accepted tests, class by class, as draft pull requests on the fork, and
 * handles the SonarQube feedback. It runs under the same campaign lease and ledger as the crew, one durable Omega
 * workflow per class (see workflow.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { AUDITOR_AGENT_ID, AUDITOR_FINAL_SCHEMA, auditorModel as configuredAuditorModel } from "../agents/auditor.js";
import { createDurableProvider, reconcileModelCalls } from "../agents/durable-provider.js";
import { createAgentProvider } from "../agents/provider-factory.js";
import type { SourceDoc } from "../contracts.js";
import { CostLedger } from "../cost/ledger.js";
import { isRecord } from "../json.js";
import type { LogFields } from "../log/jsonl.js";
import { parseMutationsXml, type PitMutation } from "../pit/parse.js";
import { readBaselineFile } from "../pipeline/baseline-step.js";
import { DEFAULT_TARGET_CONFIG, loadFixedInputs, resolveBaselineTestCount, type FixedInputs, type TargetConfigRef } from "../pipeline/config.js";
import { checkTargetConfigPin, targetConfigOf } from "../pipeline/crew-config.js";
import type { CrewSettings, ProviderPair } from "../pipeline/context.js";
import { CostRecorder } from "../pipeline/costs.js";
import { COST_FILE, CREW_CONFIG_FILE, type ProviderEnv } from "../pipeline/crew.js";
import { OutcomesStore } from "../pipeline/outcomes.js";
import { buildCorpus, createGitReader } from "../sources/corpus.js";
import { Ledger } from "../store/ledger.js";
import { runPhase as realRunPhase, type PhaseResult, type RunPhaseInput } from "../verify/docker.js";
import { createGitSource, type VerifierGit } from "../verify/verifier.js";
import { LEDGER_FILE, runCampaign, type CampaignItem, type CampaignSummary } from "../workflow/coordinator.js";
import type { TirionRunner } from "../writer/tirion-writer.js";
import { attemptRelDir } from "../workflow/step-runner.js";
import { gatekeeperConfig, sonarTimeoutMs, SONAR_POLL_MS, TOKEN_VARIABLE } from "./config.js";
import { assertSafeFork, createGithubClient, type GithubClient } from "./github.js";
import { planClasses, type ClassPlan } from "./plan.js";
import { createGitPublisher, type GitPublisher, type RunGitFn } from "./publisher.js";
import { POST_RUN_COPY_FILE, readPostRunMarker } from "./postrun-copy.js";
import { reopenClass } from "./retry.js";
import { publicationPlan, readOnlyGithub, refusingProviders, refusingPublisher, refusingSonar, reopenForRevalidation, type PublicationPlanClass } from "./revalidate.js";
import { createSonarClient, type SonarClient } from "./sonar.js";
import type { GatekeeperDeps } from "./state.js";
import { gatekeeperDir, readClassStates, writeSummary } from "./summary.js";
import { GatekeeperError, type GatekeeperSummary } from "./types.js";
import { gatekeeperRuntime } from "./workflow.js";

export interface GatekeeperOptions {
  readonly stateDir: string;
  readonly workRoot: string;
  readonly targetRepo: string;
  /** A file name inside config/; must be the one pinned to the campaign (default: the pinned one). */
  readonly targetConfig?: string | undefined;
  /** Simple or fully qualified class names; empty means every class with accepted tests. */
  readonly classes?: readonly string[];
  /** Read-only: check the fork and print what would be published. */
  readonly dryRun?: boolean;
  /**
   * Re-opens this class (simple or fully qualified name) when its recorded blocker is a retryable publication failure and
   * no branch or pull request exists for it on the fork yet; refused otherwise. The run then continues as usual.
   */
  readonly retryClass?: string | undefined;
  /**
   * Post-run revalidation of these classes (full class names; a simple name only when unambiguous) in a state directory
   * made by scripts/postrun-copy.ts: a class whose blocker was raised at recheck or reissue is rechecked again and its
   * certificates reissued, with publication, SonarQube, correction and every model call disabled. Only these classes run.
   */
  readonly revalidateClasses?: readonly string[] | undefined;
  /** A PIT mutations.xml name in the work root; by default the crew's fresh baseline in the state directory. */
  readonly baseline?: string | undefined;
  readonly baselineTests?: number | undefined;
  /** As for the crew: use when the crew ran with --allow-missing-references. */
  readonly allowMissingReferences?: boolean;
  readonly out?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  // ---- seams for tests and drills ----
  readonly fixed?: FixedInputs;
  readonly runPhase?: (input: RunPhaseInput) => Promise<PhaseResult>;
  readonly tirionRunner?: TirionRunner;
  readonly git?: VerifierGit;
  readonly corpus?: (className: string) => Promise<readonly SourceDoc[]>;
  readonly providers?: (itemId: string, env: ProviderEnv) => ProviderPair;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly userSettingsPath?: string;
  readonly tirionPath?: string;
  readonly leaseTtlMs?: number;
  readonly github?: GithubClient;
  readonly sonar?: SonarClient;
  readonly publisher?: GitPublisher;
  /** Push to this local path instead of the fork's URL (tests). */
  readonly remoteOverride?: string;
  /** Replaces the Git runner of the publisher (tests that watch argv and environment). */
  readonly gitRun?: RunGitFn;
  readonly sonarPollMs?: number;
  readonly sonarTimeoutMs?: number;
}

export interface DryRunClass {
  readonly class: string;
  readonly branch: string;
  readonly head: string;
  readonly items: number;
  readonly problem: string | null;
  readonly remoteBranch: string | null;
  readonly pullRequest: number | null;
}

export interface GatekeeperRun {
  readonly summary: GatekeeperSummary | null;
  readonly campaign: CampaignSummary | null;
  readonly dryRun: readonly DryRunClass[] | null;
  /** After a revalidation: what publishing the revalidated classes to the fork would do (read-only against GitHub). */
  readonly publicationPlan?: readonly PublicationPlanClass[] | null;
}

interface CrewConfig {
  readonly campaign: string;
  readonly limitUsd: number;
  readonly maxRounds: number;
  readonly triageCallUsd: number;
  readonly auditCallUsd: number;
  readonly writerRoundUsd: number;
  readonly triagerModel: string | null;
  readonly auditorModel: string | null;
  /** The target configuration pinned to the campaign; null for a state directory that recorded none (config/target.json). */
  readonly targetConfig: TargetConfigRef | null;
}

function numberField(o: Record<string, unknown>, key: string, fallback: number): number {
  const value = o[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The crew's own settings of this state directory (written by `crew run`). */
export function readCrewConfig(stateDir: string): CrewConfig {
  const path = join(stateDir, CREW_CONFIG_FILE);
  if (!existsSync(path)) throw new GatekeeperError("The state directory holds no crew-config.json; run the crew first.");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed) || typeof parsed["campaign"] !== "string" || typeof parsed["limitUsd"] !== "number") throw new GatekeeperError("crew-config.json is malformed.");
  return {
    campaign: parsed["campaign"],
    limitUsd: parsed["limitUsd"],
    maxRounds: numberField(parsed, "maxRounds", 3),
    triageCallUsd: numberField(parsed, "triageCallUsd", 0.25),
    auditCallUsd: numberField(parsed, "auditCallUsd", 0.75),
    writerRoundUsd: numberField(parsed, "writerRoundUsd", 0.75),
    triagerModel: typeof parsed["triagerModel"] === "string" ? parsed["triagerModel"] : null,
    auditorModel: typeof parsed["auditorModel"] === "string" ? parsed["auditorModel"] : null,
    targetConfig: targetConfigOf(parsed),
  };
}

/** Text of the baseline PIT report: the named file, else the crew's fresh baseline recorded in the state directory. */
export function baselineText(options: GatekeeperOptions, campaign: string): string {
  if (options.baseline !== undefined) return readBaselineFile(options.workRoot, options.baseline);
  const ledger = Ledger.open(join(options.stateDir, LEDGER_FILE), { readOnly: true });
  try {
    const item = ledger.listItems(campaign).find((i) => i.key === "baseline");
    const attempt = item === undefined ? undefined : ledger.latestCompletedAttempt(item.id, "baseline");
    const file = item === undefined || attempt === undefined ? undefined : join(options.stateDir, attemptRelDir(item.id, "baseline", attempt.attempt), "out", "pit", "mutations.xml");
    if (file === undefined || !existsSync(file)) throw new GatekeeperError("Name the crew's baseline report with --baseline: the state directory holds no fresh baseline.");
    return readFileSync(file, "utf8");
  } finally {
    ledger.close();
  }
}

function auditorProvider(itemId: string, env: ProviderEnv, extraEnv: NodeJS.ProcessEnv | undefined): ProviderPair {
  const s = env.settings;
  const schemas = { [AUDITOR_AGENT_ID]: AUDITOR_FINAL_SCHEMA };
  const provider: ModelProvider = createDurableProvider({
    createInner: (hooks) =>
      createAgentProvider({
        model: s.auditorModel,
        finalSchemas: schemas,
        maxBudgetUsd: s.auditCallUsd,
        agentBudgetsUsd: { auditor: s.auditCallUsd },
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
  // Only the Auditor is served here; the pair's other slot is never used.
  return { triager: provider, auditor: provider };
}

function settingsOf(options: GatekeeperOptions, fixed: FixedInputs, crew: CrewConfig, env: NodeJS.ProcessEnv): CrewSettings {
  return {
    campaignId: crew.campaign,
    stateDir: options.stateDir,
    targetRepo: options.targetRepo,
    hooksDir: join(options.stateDir, "empty-git-hooks"),
    target: fixed.target,
    verifier: fixed.verifier,
    baselineTestCount: resolveBaselineTestCount(options.baselineTests, fixed.target.baseCommit),
    maxRounds: crew.maxRounds,
    triagerModel: crew.triagerModel ?? "unused",
    auditorModel: crew.auditorModel ?? configuredAuditorModel(env),
    triagerTools: false,
    triageCallUsd: crew.triageCallUsd,
    auditCallUsd: crew.auditCallUsd,
    writerRoundUsd: crew.writerRoundUsd,
    writerTimeoutSeconds: 600,
  };
}

function wantedClasses(plans: readonly ClassPlan[], wanted: readonly string[]): ClassPlan[] {
  if (wanted.length === 0) return [...plans];
  return plans.filter((p) => wanted.some((w) => w === p.simple || w === p.className));
}

function githubOf(options: GatekeeperOptions, fixed: FixedInputs, env: NodeJS.ProcessEnv, requireToken: boolean): { github: GithubClient; token: string } {
  const token = env[TOKEN_VARIABLE] ?? "";
  if (requireToken && token === "" && options.github === undefined) throw new GatekeeperError(`${TOKEN_VARIABLE} is not set; it must be a fine-grained token limited to the fork.`);
  const config = gatekeeperConfig(fixed.target);
  return { github: options.github ?? createGithubClient({ config, token }), token };
}

async function dryRun(options: GatekeeperOptions, fixed: FixedInputs, crew: CrewConfig, env: NodeJS.ProcessEnv): Promise<GatekeeperRun> {
  const config = gatekeeperConfig(fixed.target);
  const { github } = githubOf(options, fixed, env, false);
  assertSafeFork(await github.getRepo(), config);
  const store = OutcomesStore.open(join(options.stateDir, LEDGER_FILE), { readOnly: true });
  try {
    const hooksDir = join(options.stateDir, "empty-git-hooks");
    const plans = wantedClasses(await planClasses({ store, campaign: crew.campaign, repo: options.targetRepo, hooksDir, base: fixed.target.baseCommit }), options.classes ?? []);
    const rows: DryRunClass[] = [];
    for (const plan of plans) {
      const pr = await github.findPullRequest(plan.branch);
      rows.push({
        class: plan.simple,
        branch: plan.branch,
        head: plan.head,
        items: plan.itemIds.length,
        problem: plan.problem,
        remoteBranch: (await github.getBranchSha(plan.branch)) ?? null,
        pullRequest: pr?.number ?? null,
      });
    }
    (options.out ?? (() => undefined))(JSON.stringify({ dryRun: true, repository: config.fullName, classes: rows }, null, 2));
    return { summary: null, campaign: null, dryRun: rows };
  } finally {
    store.close();
  }
}

/** The configuration to load: the one asked for, else the one pinned to the campaign, else config/target.json. */
function targetConfigName(options: GatekeeperOptions, crew: CrewConfig): string {
  return options.targetConfig ?? crew.targetConfig?.name ?? DEFAULT_TARGET_CONFIG;
}

/** Runs (or resumes) the Gatekeeper over the campaign of a state directory. */
export async function runGatekeeper(options: GatekeeperOptions): Promise<GatekeeperRun> {
  const env = options.env ?? process.env;
  const revalidateNames = options.revalidateClasses ?? [];
  const revalidating = revalidateNames.length > 0;
  if (revalidating) {
    if (options.retryClass !== undefined) throw new GatekeeperError("--revalidate-class cannot be combined with --retry-class.");
    if (options.dryRun === true) throw new GatekeeperError("--revalidate-class changes the state of a class; it cannot be combined with --dry-run.");
    if ((options.classes ?? []).length > 0) throw new GatekeeperError("--revalidate-class runs only the classes it names; it cannot be combined with --class.");
    if (readPostRunMarker(options.stateDir) === undefined) {
      throw new GatekeeperError(`--revalidate-class is refused: the state directory has no ${POST_RUN_COPY_FILE}. Make a post-run copy with scripts/postrun-copy.ts and revalidate in the copy; the campaign's own state is evidence and is never changed.`);
    }
  }
  const crew = readCrewConfig(options.stateDir);
  const fixed = options.fixed ?? loadFixedInputs(undefined, targetConfigName(options, crew));
  checkTargetConfigPin(crew.targetConfig, fixed.targetConfig, true);
  if (options.dryRun === true) {
    if (options.retryClass !== undefined) throw new GatekeeperError("--retry-class changes the state of a class; it cannot be combined with --dry-run.");
    return dryRun(options, fixed, crew, env);
  }
  const config = gatekeeperConfig(fixed.target);
  const { github, token } = githubOf(options, fixed, env, options.publisher === undefined && !revalidating);
  const settings = settingsOf(options, fixed, crew, env);
  const baselineMutations: readonly PitMutation[] = parseMutationsXml(baselineText(options, crew.campaign)).mutations;
  const store = OutcomesStore.open(join(options.stateDir, LEDGER_FILE));
  let opened: CostLedger | undefined;
  const holder: { log: ((event: string, fields: LogFields, item?: string) => void) | undefined } = { log: undefined };
  const logFn = (event: string, fields: LogFields, item?: string): void => holder.log?.(event, fields, item);
  try {
    // Opened inside the try so a failure here still closes the store (an open handle blocks cleanup on Windows).
    const costLedger = (opened = CostLedger.open(join(options.stateDir, COST_FILE), { limitUsd: crew.limitUsd }));
    const costs = new CostRecorder(costLedger, store, logFn);
    const now = options.now ?? (() => new Date());
    const publisher = revalidating
      ? refusingPublisher()
      : (options.publisher ??
        createGitPublisher({
          repo: options.targetRepo,
          hooksDir: settings.hooksDir,
          askpassDir: join(gatekeeperDir(options.stateDir), "askpass"),
          config,
          token,
          ...(options.remoteOverride === undefined ? {} : { remoteOverride: options.remoteOverride }),
          ...(options.gitRun === undefined ? {} : { run: options.gitRun }),
        }));
    // A revalidation reads the fork and nothing else: no write, no SonarQube, no model.
    const revalidated = new Set<string>();
    const revalidatedItems = new Set<string>();
    const guarded = revalidating ? readOnlyGithub(github) : github;
    const providerEnv = (itemId: string): ProviderEnv => ({ store, costs, log: (e, f) => logFn(e, f, itemId), settings });
    const deps: GatekeeperDeps = {
      settings,
      store,
      costs,
      baselineMutations,
      corpus: options.corpus ?? corpusFor(options, fixed, settings),
      git: options.git ?? createGitSource(settings.targetRepo),
      runPhase: options.runPhase ?? ((input) => realRunPhase(input)),
      tirionRunner: options.tirionRunner,
      tirionPath: options.tirionPath,
      userSettingsPath: options.userSettingsPath,
      env: options.env,
      providers: (itemId) => {
        if (revalidating) return refusingProviders(settings.auditorModel);
        return options.providers === undefined ? auditorProvider(itemId, providerEnv(itemId), options.env) : options.providers(itemId, providerEnv(itemId));
      },
      now,
      isProcessAlive: options.isProcessAlive ?? isAlive,
      sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
      campaign: crew.campaign,
      config,
      github: guarded,
      sonar: revalidating ? refusingSonar() : (options.sonar ?? createSonarClient()),
      publisher,
      sonarTimeoutMs: options.sonarTimeoutMs ?? sonarTimeoutMs(env),
      sonarPollMs: options.sonarPollMs ?? SONAR_POLL_MS,
      ...(revalidating ? { revalidate: { classes: revalidated } } : {}),
    };
    const reopened = new Set<string>();
    const campaign = await runCampaign({
      campaignId: crew.campaign,
      items: [],
      stateDir: options.stateDir,
      runtime: gatekeeperRuntime(deps, reopened, revalidatedItems),
      onlyListed: true,
      // A class that fails (a stale SonarQube analysis, a lost connection) keeps its failed status so the next run resumes
      // it at that step; an immediate second attempt would only wait again and then park the class for good.
      retryFailed: false,
      ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
      prepare: async (campaignEnv) => {
        store.bindFence(campaignEnv.fence);
        holder.log = (event, fields, item) => campaignEnv.log.append(event, fields, item);
        reconcileModelCalls(store, costs, (e, f) => logFn(e, f));
        // Safety first: nothing else happens unless the target is the configured fork.
        assertSafeFork(await guarded.getRepo(), config);
        if (revalidating) {
          const reopenedForRevalidation = reopenForRevalidation({
            ledger: campaignEnv.ledger,
            fence: campaignEnv.fence,
            log: campaignEnv.log,
            hold: campaignEnv.hold,
            stateDir: options.stateDir,
            campaign: crew.campaign,
            names: revalidateNames,
          });
          for (const r of reopenedForRevalidation) {
            revalidated.add(r.className);
            revalidatedItems.add(r.itemId);
          }
          const plans = wantedClasses(
            await planClasses({ store, campaign: crew.campaign, repo: options.targetRepo, hooksDir: settings.hooksDir, base: settings.target.baseCommit }),
            [...revalidated],
          );
          return plans.map<CampaignItem>((p) => ({ key: `gatekeeper:${p.className}:${p.head.slice(0, 12)}`, payload: { kind: "gatekeeper", className: p.className } }));
        }
        const retry = options.retryClass;
        if (retry !== undefined) {
          reopened.add(await reopenClass({ ledger: campaignEnv.ledger, fence: campaignEnv.fence, log: campaignEnv.log, hold: campaignEnv.hold, stateDir: options.stateDir, campaign: crew.campaign, github, name: retry }));
        }
        const asked = options.classes ?? [];
        const plans = wantedClasses(
          await planClasses({ store, campaign: crew.campaign, repo: options.targetRepo, hooksDir: settings.hooksDir, base: settings.target.baseCommit }),
          retry !== undefined && asked.length > 0 ? [...asked, retry] : asked,
        );
        return plans.map<CampaignItem>((p) => ({ key: `gatekeeper:${p.className}:${p.head.slice(0, 12)}`, payload: { kind: "gatekeeper", className: p.className } }));
      },
    });
    const summary = writeSummary(options.stateDir, crew.campaign, now());
    if (!revalidating) return { summary, campaign, dryRun: null };
    const rows = await publicationPlan({
      states: readClassStates(options.stateDir).filter((s) => revalidated.has(s.className)),
      github: guarded,
      config,
      repo: options.targetRepo,
      hooksDir: settings.hooksDir,
    });
    (options.out ?? (() => undefined))(JSON.stringify({ dryRun: true, revalidated: true, repository: config.fullName, classes: rows }, null, 2));
    return { summary, campaign, dryRun: null, publicationPlan: rows };
  } finally {
    holder.log = undefined;
    try {
      store.close();
    } finally {
      opened?.close();
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function corpusFor(options: GatekeeperOptions, fixed: FixedInputs, settings: CrewSettings): (className: string) => Promise<readonly SourceDoc[]> {
  const cache = new Map<string, Promise<readonly SourceDoc[]>>();
  return (className) => {
    let docs = cache.get(className);
    if (docs === undefined) {
      docs = buildCorpus({
        className,
        baseCommit: settings.target.baseCommit,
        git: createGitReader(settings.targetRepo, settings.target.baseCommit),
        workRoot: options.workRoot,
        config: fixed.sources,
        lock: fixed.lock,
        allowMissingReferences: options.allowMissingReferences === true,
      }).then((c) => c.docs);
      cache.set(className, docs);
    }
    return docs;
  };
}
