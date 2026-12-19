/**
 * Recovery drill for the REAL crew ("pull the plug"). One real campaign with one real work item is started four times:
 *
 *   start 1  --hold baseline:after-effect   the baseline container has finished; our ledger does not know yet  -> SIGKILL
 *   start 2  --hold writer:after-effect     Tirion has finished; our ledger does not know yet                  -> SIGKILL
 *   start 3  --hold certify:before-effect   verification and audit are done; no certificate yet                -> SIGKILL
 *   start 4  no hold                        must finish
 *
 * Each coordinator is a separate OS process (the real crew CLI). The drill waits for the real drill.hold record in
 * run.jsonl, kills only that process, confirms it is dead, and restarts it with the same campaign and state. Paid work
 * therefore happens once. Everything is measured from run.jsonl, the SQLite ledger, the cost ledger and Git
 * (scripts/lib/crew-measure.ts); nothing is assumed. If the item ends held or rejected before a hold is reached, the
 * recovery checks still apply and the disposition is reported as it is.
 *
 * Usage (names are inside the work root, GRAVEYARD_WORK_ROOT or .work):
 *   npm run drill:crew -- --state <name> --target <name> --limit-usd <n> [--class <SimpleName>]... [--cluster <id>]
 *                         [--campaign <id>] [--baseline-tests <n>]
 *
 * Evidence: evidence/recovery/<UTC timestamp>-crew.json. The exit code is non-zero if any check fails.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { compareCodeUnits } from "../src/compare.js";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { isRecord } from "../src/json.js";
import { readJsonl, type LogRecord } from "../src/log/jsonl.js";
import { loadFixedInputs } from "../src/pipeline/config.js";
import { isAlive, killAndConfirm, raceTimeout, spawnTracked, waitForExit, type CoordinatorProcess } from "./lib/coordinator-process.js";
import { assertNoAbsolutePaths, measure, splitRuns, type BaselineFacts, type Check, type CostEntry, type StartFacts } from "./lib/crew-measure.js";
import {
  baselineFacts,
  dockerVersion,
  gitVersion,
  headOf,
  git,
  readBaselineReport,
  readCertificates,
  readCostEntries,
  readGitFacts,
  readLedgerFacts,
  readModelCalls,
  runningContainers,
} from "./lib/crew-sources.js";
import { utcClock } from "./lib/live-log.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** The holds of the first three starts; the fourth start has none and must finish. */
const HOLDS: readonly string[] = ["baseline:after-effect", "writer:after-effect", "certify:before-effect"];
/** A baseline container run, a Tirion round or a verification can take long; the waits are generous. */
const HOLD_TIMEOUT_MS = 60 * 60 * 1000;
const FINISH_TIMEOUT_MS = 2 * 60 * 60 * 1000;

interface DrillArgs {
  readonly state: string;
  readonly target: string;
  readonly classes: readonly string[];
  readonly cluster: string | undefined;
  readonly limitUsd: string;
  readonly campaign: string;
  readonly baselineTests: string | undefined;
}

function parseDrillArgs(argv: readonly string[]): DrillArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      state: { type: "string" },
      target: { type: "string" },
      class: { type: "string", multiple: true },
      cluster: { type: "string" },
      "limit-usd": { type: "string" },
      campaign: { type: "string" },
      "baseline-tests": { type: "string" },
    },
    strict: true,
  });
  const limit = values["limit-usd"];
  if (values.state === undefined || values.target === undefined || limit === undefined) {
    throw new Error("Usage: npm run drill:crew -- --state <name> --target <name> --limit-usd <n> [--class <SimpleName>]... [--cluster <id>]");
  }
  if (!Number.isFinite(Number(limit)) || Number(limit) <= 0) throw new Error("--limit-usd must be a positive number.");
  return {
    state: values.state,
    target: values.target,
    classes: values.class ?? [],
    cluster: values.cluster,
    limitUsd: limit,
    campaign: values.campaign ?? `crew-drill-${new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-")}`,
    baselineTests: values["baseline-tests"],
  };
}

// ---------------------------------------------------------------------------------------------
// Process handling
// ---------------------------------------------------------------------------------------------

function note(text: string): void {
  console.log(`  ${utcClock(new Date())}  drill: ${text}`);
}

/** Shows the coordinator's own live output (its real events) line by line. */
function forwardOutput(proc: CoordinatorProcess): void {
  const forward = (stream: NodeJS.ReadableStream | null, prefix: string): void => {
    let pending = "";
    stream?.on("data", (chunk: Buffer) => {
      const lines = (pending + chunk.toString("utf8")).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim() !== "") console.log(`${prefix}${line.trimEnd()}`);
    });
    stream?.on("end", () => {
      if (pending.trim() !== "") console.log(`${prefix}${pending.trimEnd()}`);
    });
  };
  forward(proc.child.stdout, "  | ");
  forward(proc.child.stderr, "  ! ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function crewArguments(args: DrillArgs, hold: string | null): string[] {
  return [
    "--import",
    "tsx",
    join(REPO_ROOT, "scripts", "crew.ts"),
    "run",
    "--campaign",
    args.campaign,
    "--state",
    args.state,
    "--target",
    args.target,
    "--baseline",
    "fresh",
    "--limit-usd",
    args.limitUsd,
    "--limit",
    "1",
    ...args.classes.flatMap((c) => ["--class", c]),
    ...(args.cluster === undefined ? [] : ["--cluster", args.cluster]),
    ...(args.baselineTests === undefined ? [] : ["--baseline-tests", args.baselineTests]),
    ...(hold === null ? [] : ["--hold", hold]),
  ];
}

type HoldWait = { readonly kind: "held"; readonly record: LogRecord } | { readonly kind: "exited" };

/** Waits for this process's own drill.hold record, or for the process to end by itself. */
async function waitForHoldOrExit(stateDir: string, proc: CoordinatorProcess, timeoutMs: number): Promise<HoldWait> {
  let exited = false;
  void proc.exit.then(() => {
    exited = true;
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hold = readJsonl(join(stateDir, "run.jsonl")).records.find((r) => r.event === "drill.hold" && r.pid === proc.pid);
    if (hold !== undefined) return { kind: "held", record: hold };
    if (exited) return { kind: "exited" };
    if (Date.now() > deadline) {
      proc.child.kill("SIGKILL");
      throw new Error("Timed out waiting for the drill.hold event.");
    }
    await sleep(40);
  }
}

interface Snapshot {
  readonly baselineHashAtKill: string | null;
  readonly costs: readonly CostEntry[];
}

interface DrillState {
  readonly args: DrillArgs;
  readonly stateDir: string;
  readonly starts: StartFacts[];
  snapshot: Snapshot;
  live: CoordinatorProcess | undefined;
}

async function runOneStart(drill: DrillState, index: number, hold: string | null): Promise<{ facts: StartFacts; finished: boolean }> {
  const spawnedAt = new Date().toISOString();
  note(hold === null ? `start ${index}: no hold, runs to the end` : `start ${index}: --hold ${hold}`);
  const proc = spawnTracked(process.execPath, crewArguments(drill.args, hold), REPO_ROOT, { ...process.env, GRAVEYARD_WORK_ROOT: workRoot() });
  drill.live = proc;
  forwardOutput(proc);
  const base = { index, hold, pid: proc.pid, spawnedAt };
  if (hold === null) {
    const exit = await waitForExit(proc, FINISH_TIMEOUT_MS);
    await raceTimeout(proc.closed, 5000);
    return { facts: { ...base, holdAt: null, killSentAt: null, killConfirmedAt: null, confirmedDead: false, exitCode: exit.code, exitedAt: new Date().toISOString() }, finished: true };
  }
  const waited = await waitForHoldOrExit(drill.stateDir, proc, HOLD_TIMEOUT_MS);
  if (waited.kind === "exited") {
    const exit = await proc.exit;
    note(`start ${index} ended by itself (exit code ${String(exit.code)}) before reaching ${hold}`);
    return { facts: { ...base, holdAt: null, killSentAt: null, killConfirmedAt: null, confirmedDead: false, exitCode: exit.code, exitedAt: new Date().toISOString() }, finished: true };
  }
  note(`drill.hold seen at ${waited.record.ts} (pid ${proc.pid}); sending SIGKILL to the coordinator only`);
  const killSentAt = new Date().toISOString();
  const kill = await killAndConfirm(proc);
  const killConfirmedAt = new Date().toISOString();
  note(kill.confirmedDead ? "coordinator is dead" : "coordinator NOT confirmed dead");
  return {
    facts: { ...base, holdAt: waited.record.ts, killSentAt, killConfirmedAt, confirmedDead: kill.confirmedDead, exitCode: kill.exitCode, exitedAt: killConfirmedAt },
    finished: false,
  };
}

function takeSnapshot(drill: DrillState, previous: Snapshot, index: number): Snapshot {
  const report = readBaselineReport(drill.stateDir, drill.args.campaign);
  return {
    baselineHashAtKill: index === 1 ? report.fileHash : previous.baselineHashAtKill,
    costs: readCostEntries(drill.stateDir),
  };
}

// ---------------------------------------------------------------------------------------------
// Preconditions and evidence
// ---------------------------------------------------------------------------------------------

function checkPreconditions(stateDir: string, targetRepo: string, campaign: string): string {
  if (existsSync(stateDir) && readdirSync(stateDir).length > 0) {
    throw new Error("The state directory is not empty. The drill needs a fresh state so that paid work happens once; pass a new --state name.");
  }
  if (!existsSync(targetRepo)) throw new Error("The target directory does not exist in the work root.");
  const status = git(targetRepo, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status !== "") throw new Error("The target clone's working tree is not clean.");
  if (git(targetRepo, ["for-each-ref", `refs/heads/graveyard/${campaign}/`]) !== "") throw new Error(`The target already holds refs of campaign ${campaign}.`);
  return headOf(targetRepo);
}

function omegaVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", "@future-agi", "omega-core", "package.json"), "utf8"));
  return isRecord(parsed) && typeof parsed["version"] === "string" ? parsed["version"] : "unknown";
}

function readConfigModels(stateDir: string): { triager: string | null; auditor: string | null } {
  const path = join(stateDir, "crew-config.json");
  if (!existsSync(path)) return { triager: null, auditor: null };
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const pick = (key: string): string | null => (isRecord(parsed) && typeof parsed[key] === "string" ? parsed[key] : null);
  return { triager: pick("triagerModel"), auditor: pick("auditorModel") };
}

function countPerStep(rows: readonly { step: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) out[row.step] = (out[row.step] ?? 0) + 1;
  return out;
}

function dispositionReasons(records: readonly LogRecord[]): unknown {
  const last = [...records].reverse().find((r) => r.event === "item.disposition");
  return last === undefined ? null : last["reasons"] ?? null;
}

function writerModels(records: readonly LogRecord[]): string[] {
  const models = new Set<string>();
  for (const r of records) {
    if (r.event === "writer.completed" && Array.isArray(r["served_models"])) for (const m of r["served_models"] as unknown[]) if (typeof m === "string") models.add(m);
  }
  return [...models].sort(compareCodeUnits);
}

function costSummary(entries: readonly CostEntry[]): Record<string, unknown> {
  const byAgent: Record<string, { calls: number; charged_usd: number }> = {};
  for (const e of entries) {
    const bucket = byAgent[e.agent] ?? { calls: 0, charged_usd: 0 };
    byAgent[e.agent] = { calls: bucket.calls + 1, charged_usd: bucket.charged_usd + e.chargedUsd };
  }
  return {
    total_charged_usd: entries.reduce((total, e) => total + e.chargedUsd, 0),
    calls: entries.length,
    unknown_cost_calls: entries.filter((e) => e.costSource === "unknown").length,
    by_agent: byAgent,
  };
}

interface FinalInputs {
  readonly drill: DrillState;
  readonly baseCommit: string;
  readonly headBefore: string;
}

interface Collected {
  readonly evidence: Record<string, unknown>;
  readonly checks: readonly Check[];
  readonly pass: boolean;
}

function collectEvidence(final: FinalInputs): Collected {
  const { drill, baseCommit, headBefore } = final;
  const { stateDir, args } = drill;
  const records = readJsonl(join(stateDir, "run.jsonl")).records;
  const ledger = readLedgerFacts(stateDir, args.campaign);
  const costsFinal = readCostEntries(stateDir);
  const baseline: BaselineFacts = baselineFacts(drill.snapshot.baselineHashAtKill, readBaselineReport(stateDir, args.campaign));
  const gitFacts = readGitFacts(resolveInWorkspace(workRoot(), args.target), args.campaign, baseCommit, headBefore);
  const certificates = readCertificates(stateDir);
  const containers = runningContainers();
  const m = measure({
    records,
    starts: drill.starts,
    baseline,
    costsBeforeLastRestart: drill.snapshot.costs,
    costsFinal,
    modelCalls: readModelCalls(stateDir),
    attempts: ledger.attempts,
    workItems: ledger.workItems,
    dispositions: ledger.dispositions,
    certificates,
    git: gitFacts,
    containers,
  });
  const pass = m.checks.every((c) => c.pass);
  const models = readConfigModels(stateDir);
  return {
    pass,
    checks: m.checks,
    evidence: {
      disposition: m.disposition,
      disposition_reasons: dispositionReasons(records),
      timeline: m.timeline,
      measurements: {
        baseline: { ...baseline },
        model_calls: m.model,
        writer_rounds: m.writer,
        steps_executed_per_step_name: countPerStep(records.filter((r) => r.event === "step.executed").map((r) => ({ step: typeof r["step"] === "string" ? r["step"] : "" }))),
        attempts_per_step_name: countPerStep(ledger.attempts),
        costs: m.costs,
        work_items: ledger.workItems.map((i) => ({ key: i.key, status: i.status })),
        dispositions: ledger.dispositions,
        git: gitFacts,
        certificates,
        running_containers_with_our_prefix: containers,
        run_ids: splitRuns(records).length,
      },
      costs: costSummary(costsFinal),
      versions: {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        sqlite: process.versions.sqlite ?? "unknown",
        omega_core: omegaVersion(),
        git: gitVersion(),
        docker: dockerVersion(),
        verifier_image_id: loadFixedInputs().verifier.imageId,
        triager_model: models.triager,
        auditor_model: models.auditor,
        writer_served_models: writerModels(records),
      },
    },
  };
}

function printChecks(checks: readonly Check[]): void {
  for (const c of checks) console.log(`  [${c.pass ? "PASS" : "FAIL"}] ${c.name} (expected ${c.expected}; actual ${c.actual})`);
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function runAllStarts(drill: DrillState): Promise<void> {
  const plan: (string | null)[] = [...HOLDS, null];
  for (const [i, hold] of plan.entries()) {
    const index = i + 1;
    const { facts, finished } = await runOneStart(drill, index, hold);
    drill.starts.push(facts);
    drill.live = undefined;
    if (finished) return;
    // The state right after a kill is what the next restart starts from.
    drill.snapshot = takeSnapshot(drill, drill.snapshot, index);
  }
}

async function stopLeftover(drill: DrillState): Promise<void> {
  const proc = drill.live;
  if (proc !== undefined && isAlive(proc.pid)) await killAndConfirm(proc);
}

async function main(): Promise<number> {
  const startedAt = new Date();
  const args = parseDrillArgs(process.argv.slice(2));
  const root = workRoot();
  const stateDir = resolveInWorkspace(root, args.state);
  const targetRepo = resolveInWorkspace(root, args.target);
  const headBefore = checkPreconditions(stateDir, targetRepo, args.campaign);
  const baseCommit = loadFixedInputs().target.baseCommit;
  const drill: DrillState = { args, stateDir, starts: [], snapshot: { baselineHashAtKill: null, costs: [] }, live: undefined };
  console.log(`\n== Crew recovery drill, campaign ${args.campaign}, state ${args.state}, target ${args.target}`);
  let error: string | null = null;
  try {
    await runAllStarts(drill);
  } catch (error_) {
    error = error_ instanceof Error ? error_.message.replaceAll(root, "<work root>") : String(error_);
    console.log(`  [FAIL] drill error: ${error.split("\n")[0]}`);
  } finally {
    await stopLeftover(drill);
  }
  const collected: Collected = error === null ? collectEvidence({ drill, baseCommit, headBefore }) : { pass: false, checks: [], evidence: {} };
  const pass = error === null && collected.pass;
  printChecks(collected.checks);
  const evidence = {
    schema: 1,
    drill: "crew-pull-the-plug",
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    pass,
    campaign: args.campaign,
    arguments: { state: args.state, target: args.target, classes: args.classes, cluster: args.cluster ?? null, limit_usd: Number(args.limitUsd), baseline: "fresh", work_items: 1 },
    holds: [...HOLDS, null],
    starts: drill.starts,
    ...(error === null ? {} : { error: error.slice(0, 600) }),
    ...collected.evidence,
    checks: collected.checks,
  };
  const serialized = JSON.stringify(evidence, null, 2).replaceAll(root.replaceAll("\\", "\\\\"), "<work root>");
  assertNoAbsolutePaths(serialized);
  const stamp = startedAt.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const relative = `evidence/recovery/${stamp}-crew.json`;
  writeJsonAtomic(join(REPO_ROOT, relative), JSON.parse(serialized));
  console.log(`\nCrew drill ${pass ? "PASSED" : "FAILED"}; evidence written to ${relative}`);
  return pass ? 0 : 1;
}

process.exitCode = await main();
