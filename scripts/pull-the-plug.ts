/**
 * Recovery drill ("pull the plug"). For each of three interruption points it starts the real
 * coordinator as a separate OS process, waits for the real log event, kills it abruptly,
 * restarts it with the same campaign and measures what happened from the run log, the ledger
 * and Git. Nothing is hardcoded: every number comes from those three sources, and every "actual"
 * text of a check is derived from the measurement that decided it.
 *
 * Each scenario gets its own temporary directory, which is the coordinator's work root
 * (GRAVEYARD_WORK_ROOT); the items file and the state directory are passed to it by name.
 *
 * Usage: npm run drill
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { readJsonl, type LogRecord } from "../src/log/jsonl.js";
import { workItemId } from "../src/store/ids.js";
import { Ledger, type StepAttempt } from "../src/store/ledger.js";
import { gitExecutable } from "../src/tools/executables.js";
import {
  isAlive,
  killAndConfirm,
  startCoordinator,
  waitForExit,
  waitForLogEvent,
  type CoordinatorProcess,
} from "./lib/coordinator-process.js";
import { LiveLog } from "./lib/live-log.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CAMPAIGN = "drill";
const ITEMS_NAME = "items.json";
const STATE_NAME = "state";
const ITEM_KEYS = ["item-1", "item-2", "item-3"] as const;
const TARGET_KEY = "item-2";
const STEPS = ["select", "verify", "publish", "report"] as const;
type StepName = (typeof STEPS)[number];

interface Scenario {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly hold: string;
  /** Step expected to be the only one repeated after the restart. */
  readonly interruptedStep: StepName;
  /** How long item 2's real verify child runs, in ms. */
  readonly targetVerifyMs: number;
}

const SCENARIOS: readonly Scenario[] = [
  {
    id: "A",
    name: "after-saved-step",
    description: "killed after the checkpoint of select on item 2 was saved, before verify finished",
    hold: `verify:before-effect:${TARGET_KEY}`,
    interruptedStep: "verify",
    targetVerifyMs: 300,
  },
  {
    id: "B",
    name: "during-verification",
    description: "killed while the real verify child of item 2 was running",
    hold: `verify:running:${TARGET_KEY}`,
    interruptedStep: "verify",
    targetVerifyMs: 8000,
  },
  {
    id: "C",
    name: "around-external-action",
    description: "killed after the Git ref of item 2 existed but before its checkpoint was saved",
    hold: `publish:after-effect:${TARGET_KEY}`,
    interruptedStep: "publish",
    targetVerifyMs: 300,
  },
];

interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: string;
  readonly actual: string;
}

type AddCheck = (name: string, pass: boolean, expected: string, actual: string) => void;

function git(repo: string, args: string[]): string {
  return execFileSync(gitExecutable(), ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function makeRepo(repo: string): string {
  mkdirSync(repo, { recursive: true });
  execFileSync(gitExecutable(), ["init", "--quiet", repo], { windowsHide: true });
  writeFileSync(join(repo, "README.txt"), "drill fixture\n");
  git(repo, ["add", "README.txt"]);
  git(repo, [
    "-c",
    "user.name=Drill",
    "-c",
    "user.email=drill@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "drill commit",
  ]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function listRefs(repo: string): Map<string, string[]> {
  const out = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", `refs/graveyard/${CAMPAIGN}/`]);
  const byItem = new Map<string, string[]>();
  for (const line of out === "" ? [] : out.split("\n")) {
    const [ref = "", commit = ""] = line.trim().split(" ");
    const item = ref.split("/").pop() ?? "";
    byItem.set(item, [...(byItem.get(item) ?? []), commit]);
  }
  return byItem;
}

interface Snapshot {
  readonly itemStatus: Record<string, string>;
  readonly completedItems: string[];
  readonly attempts: Record<string, { step: string; attempt: number; status: string }[]>;
  readonly checkpointCounts: Record<string, number>;
  readonly latestCheckpointNodes: Record<string, string[]>;
  readonly effects: Record<string, string>;
  readonly completedAttempts: { item: string; step: string }[];
}

function snapshotLedger(stateDir: string, itemIds: Record<string, string>): Snapshot {
  const ledger = Ledger.open(join(stateDir, "ledger.sqlite"), { readOnly: true });
  try {
    const itemStatus: Record<string, string> = {};
    const attempts: Snapshot["attempts"] = {};
    const checkpointCounts: Record<string, number> = {};
    const latestCheckpointNodes: Record<string, string[]> = {};
    const completedAttempts: { item: string; step: string }[] = [];
    for (const item of ledger.listItems(CAMPAIGN)) {
      itemStatus[item.key] = item.status;
      const list: StepAttempt[] = ledger.listAttempts(item.id);
      attempts[item.key] = list.map((a) => ({ step: a.step, attempt: a.attempt, status: a.status }));
      for (const a of list) {
        if (a.status === "completed") {
          completedAttempts.push({ item: item.key, step: a.step });
        }
      }
      const thread = `${CAMPAIGN}:${item.id}`;
      checkpointCounts[item.key] = ledger.countCheckpoints(thread);
      const latest = ledger.latestCheckpoint(thread);
      latestCheckpointNodes[item.key] =
        latest === undefined ? [] : (JSON.parse(latest.body) as { completedNodeIds: string[] }).completedNodeIds;
    }
    const effects: Record<string, string> = {};
    for (const effect of ledger.listEffects()) {
      const owner = Object.entries(itemIds).find(([, id]) => effect.idempotencyKey.endsWith(id))?.[0] ?? "unknown";
      effects[owner] = effect.status;
    }
    return {
      itemStatus,
      completedItems: Object.entries(itemStatus)
        .filter(([, status]) => status === "completed")
        .map(([key]) => key),
      attempts,
      checkpointCounts,
      latestCheckpointNodes,
      effects,
      completedAttempts,
    };
  } finally {
    ledger.close();
  }
}

const countBy = (records: LogRecord[], event: string, key: string, item: string, field = "step"): number =>
  records.filter((r) => r.event === event && r.item === item && r[field] === key).length;

/** Everything one scenario needs that is created before the first coordinator starts. */
interface Fixture {
  readonly dir: string;
  readonly stateDir: string;
  readonly repo: string;
  readonly commit: string;
  readonly itemIds: Record<string, string>;
  readonly targetId: string;
}

function prepareFixture(scenario: Scenario, tempRoot: string): Fixture {
  const dir = mkdtempSync(join(tempRoot, `scenario-${scenario.id}-`));
  const repo = join(dir, "repo");
  const commit = makeRepo(repo);
  const itemIds: Record<string, string> = Object.fromEntries(ITEM_KEYS.map((key) => [key, workItemId(CAMPAIGN, key)]));
  const items = ITEM_KEYS.map((key) => {
    const ms = key === TARGET_KEY ? scenario.targetVerifyMs : 300;
    return {
      key,
      payload: {
        verify: {
          argv: [process.execPath, "-e", `setTimeout(() => console.log("verified ${key}"), ${ms})`],
          timeoutMs: 120_000,
        },
        publish: { repoPath: repo, commit },
      },
    };
  });
  writeFileSync(join(dir, ITEMS_NAME), JSON.stringify(items, null, 2));
  return { dir, stateDir: join(dir, STATE_NAME), repo, commit, itemIds, targetId: itemIds[TARGET_KEY] ?? "" };
}

function coordinatorOptions(fixture: Fixture): Parameters<typeof startCoordinator>[0] {
  return {
    repoRoot: REPO_ROOT,
    workRoot: fixture.dir,
    campaign: CAMPAIGN,
    itemsName: ITEMS_NAME,
    stateName: STATE_NAME,
  };
}

function childPidOf(records: LogRecord[], targetId: string): number | undefined {
  const started = records.find((r) => r.event === "verify.child.started" && r.item === targetId);
  return typeof started?.child_pid === "number" ? started.child_pid : undefined;
}

/** Scenario A: the select checkpoint is saved and verify has not finished. */
function checkBeforeKillA(fixture: Fixture, log: LogRecord[], check: AddCheck): void {
  const loggedSaved = log.some((r) => r.event === "checkpoint.saved" && r.item === fixture.targetId && r.step === "select");
  const nodes = snapshotLedger(fixture.stateDir, fixture.itemIds).latestCheckpointNodes[TARGET_KEY] ?? [];
  const ledgerSaved = nodes.includes("select");
  check(
    "select checkpoint of item 2 saved before the kill",
    loggedSaved && ledgerSaved,
    "saved in the log and in the ledger",
    `log ${loggedSaved ? "has" : "lacks"} checkpoint.saved for select, ledger ${ledgerSaved ? "has" : "lacks"} the select node`,
  );
  const verifyFinished = nodes.includes("verify");
  check("verify of item 2 not finished at the kill", !verifyFinished, "not finished", verifyFinished ? "finished" : "not finished");
}

/** Observed text for the verify child pid check. */
function describeChildPid(childPid: number, alive: boolean): string {
  if (childPid <= 0) {
    return "no child pid recorded";
  }
  return `child pid recorded, ${alive ? "alive" : "not alive"}`;
}

/** Observed text for the per-item ref check. */
function describeRefs(commits: readonly string[], expectedCommit: string): string {
  if (commits.length !== 1) {
    return `${commits.length} refs`;
  }
  return `1 ref, ${commits[0] === expectedCommit ? "at the expected commit" : "at another commit"}`;
}

/** Scenario B: the real verify child is alive. Returns facts for the evidence. */
function checkBeforeKillB(fixture: Fixture, log: LogRecord[], check: AddCheck): Record<string, unknown> {
  const childPid = childPidOf(log, fixture.targetId) ?? -1;
  const alive = childPid > 0 && isAlive(childPid);
  check(
    "verify child of item 2 was running at the kill",
    alive,
    "child pid recorded and alive",
    describeChildPid(childPid, alive),
  );
  return { childPidRecorded: childPid > 0, childAliveAtKill: alive };
}

/** Scenario C: the Git ref exists but its checkpoint was not saved. */
function checkBeforeKillC(fixture: Fixture, check: AddCheck): void {
  const refsNow = listRefs(fixture.repo).get(fixture.targetId) ?? [];
  check("ref of item 2 existed at the kill", refsNow.length === 1, "1 ref", `${refsNow.length} refs`);
  const nodes = snapshotLedger(fixture.stateDir, fixture.itemIds).latestCheckpointNodes[TARGET_KEY] ?? [];
  const publishSaved = nodes.includes("publish");
  check(
    "publish checkpoint of item 2 not saved at the kill",
    !publishSaved,
    "no publish checkpoint",
    publishSaved ? "saved" : "none",
  );
}

function checkBeforeKill(scenario: Scenario, fixture: Fixture, log: LogRecord[], check: AddCheck): Record<string, unknown> {
  if (scenario.id === "A") {
    checkBeforeKillA(fixture, log, check);
    return {};
  }
  if (scenario.id === "B") {
    return checkBeforeKillB(fixture, log, check);
  }
  checkBeforeKillC(fixture, check);
  return {};
}

/** The orphaned verify child outlives its coordinator; stop it so the drill leaves nothing behind. */
function terminateOrphan(childPid: number | undefined): boolean {
  if (childPid === undefined || !isAlive(childPid)) {
    return false;
  }
  try {
    process.kill(childPid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/** Reruns of a step: steps executed in both the first and the second run, as "<item key>:<step>". */
function rerunStepsOf(run1: LogRecord[], run2: LogRecord[], itemIds: Record<string, string>): string[] {
  return STEPS.flatMap((step) =>
    ITEM_KEYS.filter((key) => {
      const id = itemIds[key] ?? "";
      return countBy(run1, "step.executed", step, id) > 0 && countBy(run2, "step.executed", step, id) > 0;
    }).map((key) => `${key}:${step}`),
  );
}

interface PerItemMeasurements {
  readonly stepExecutedTotals: Record<string, Record<string, number>>;
  readonly refsPerItem: Record<string, number>;
  readonly createdPerItem: Record<string, number>;
}

/** Per-item checks: exactly one ref at the expected commit, one effect.created, a report on disk. */
function checkItems(fixture: Fixture, all: LogRecord[], check: AddCheck): PerItemMeasurements {
  const refs = listRefs(fixture.repo);
  const stepExecutedTotals: Record<string, Record<string, number>> = {};
  const refsPerItem: Record<string, number> = {};
  const createdPerItem: Record<string, number> = {};
  for (const key of ITEM_KEYS) {
    const id = fixture.itemIds[key] ?? "";
    const commits = refs.get(id) ?? [];
    stepExecutedTotals[key] = Object.fromEntries(STEPS.map((step) => [step, countBy(all, "step.executed", step, id)]));
    refsPerItem[key] = commits.length;
    createdPerItem[key] = all.filter((r) => r.event === "effect.created" && r.item === id).length;
    const refOk = commits.length === 1 && commits[0] === fixture.commit;
    check(
      `refs for ${key}`,
      refOk,
      "exactly 1 ref at the expected commit",
      describeRefs(commits, fixture.commit),
    );
    check(`effect.created events for ${key}`, createdPerItem[key] === 1, "1", String(createdPerItem[key]));
    const reportPresent = existsSync(join(fixture.stateDir, "artifacts", id, "report.json"));
    check(`report written for ${key}`, reportPresent, "report.json present", reportPresent ? "report.json present" : "report.json missing");
  }
  return { stepExecutedTotals, refsPerItem, createdPerItem };
}

interface RestartMeasurements {
  readonly before: Snapshot;
  readonly after: Snapshot;
  readonly run1: LogRecord[];
  readonly run2: LogRecord[];
  readonly reexecutedCompleted: LogRecord[];
  readonly rerunSteps: string[];
  readonly unknownMarked: string[];
  readonly items: PerItemMeasurements;
  readonly torn: boolean;
  readonly corrupt: number;
}

/** Checks everything that must hold after the restart finished and returns what was measured. */
function checkAfterRestart(
  scenario: Scenario,
  fixture: Fixture,
  before: Snapshot,
  firstRunId: unknown,
  restartExitCode: number | null,
  check: AddCheck,
): RestartMeasurements {
  check("restart exits with code 0", restartExitCode === 0, "exit code 0", `exit code ${String(restartExitCode)}`);
  const logRead = readJsonl(join(fixture.stateDir, "run.jsonl"));
  const all = logRead.records;
  const run1 = all.filter((r) => r.run_id === firstRunId);
  const run2 = all.filter((r) => r.run_id !== firstRunId);
  const after = snapshotLedger(fixture.stateDir, fixture.itemIds);

  check(
    "items completed before the kill stay completed with the same ids",
    before.completedItems.every((key) => after.completedItems.includes(key)),
    "completed-before is a subset of completed-after",
    `before=[${before.completedItems.join(",")}] after=[${after.completedItems.join(",")}]`,
  );
  const reexecutedCompleted = run2.filter(
    (r) =>
      r.event === "step.executed" &&
      before.completedAttempts.some((c) => fixture.itemIds[c.item] === r.item && c.step === r.step),
  );
  check("completed steps repeated", reexecutedCompleted.length === 0, "0", String(reexecutedCompleted.length));
  const rerunSteps = rerunStepsOf(run1, run2, fixture.itemIds);
  const expectedRerun = `${TARGET_KEY}:${scenario.interruptedStep}`;
  check(
    "only the interrupted step ran again",
    rerunSteps.length === 1 && rerunSteps[0] === expectedRerun,
    expectedRerun,
    rerunSteps.join(",") || "none",
  );
  const items = checkItems(fixture, all, check);
  check(
    "all items completed after the restart",
    ITEM_KEYS.every((key) => after.itemStatus[key] === "completed"),
    "completed x3",
    ITEM_KEYS.map((key) => `${key}=${after.itemStatus[key] ?? "missing"}`).join(","),
  );
  const unknownMarked = run2.filter((r) => r.event === "attempt.unknown").map((r) => `${String(r.step)}#${String(r.attempt)}`);
  check(
    "the attempt left open by the dead run was marked unknown",
    unknownMarked.length >= 1,
    ">= 1 attempt.unknown",
    unknownMarked.join(",") || "none",
  );
  check(
    "run log has no torn or corrupt line after the restart",
    !logRead.tornLastLine && logRead.corruptLines <= 1,
    "no torn tail, at most one cut line",
    `torn=${String(logRead.tornLastLine)} corrupt=${logRead.corruptLines}`,
  );
  return {
    before,
    after,
    run1,
    run2,
    reexecutedCompleted,
    rerunSteps,
    unknownMarked,
    items,
    torn: logRead.tornLastLine,
    corrupt: logRead.corruptLines,
  };
}

const elapsed = (fromTs: string | undefined, toTs: string | undefined): number | null =>
  fromTs === undefined || toTs === undefined ? null : Date.parse(toTs) - Date.parse(fromTs);

/** Total time per step name between "step.executed" and "step.completed" of the same attempt, from log timestamps. */
function stepDurations(records: LogRecord[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const started of records.filter((r) => r.event === "step.executed")) {
    const done = records.find(
      (r) => r.event === "step.completed" && r.item === started.item && r.step === started.step && r.attempt === started.attempt,
    );
    const ms = elapsed(started.ts, done?.ts);
    if (ms !== null) {
      const step = String(started.step);
      totals[step] = (totals[step] ?? 0) + ms;
    }
  }
  return totals;
}

/** Wall-clock marks taken by the drill around one scenario, in ms from `performance.now()`. */
interface Marks {
  readonly firstSpawned: number;
  readonly holdSeen: number;
  readonly killStarted: number;
  readonly killConfirmed: number;
  readonly restartSpawned: number;
  readonly restartExited: number;
  /** Date.now() at the first and the second spawn, to compare with log timestamps. */
  readonly firstSpawnedEpoch: number;
  readonly restartSpawnedEpoch: number;
}

/**
 * Real durations of one scenario. "start_to_hold" runs from spawning the first coordinator to seeing its
 * drill.hold record; "kill_to_restart_finished" from the kill to the restart's exit. The rest splits those
 * spans with the run log's own timestamps: process start-up, lease acquisition and work.
 */
function timingOf(marks: Marks, run1: LogRecord[], run2: LogRecord[]): Record<string, unknown> {
  const first1 = run1[0]?.ts;
  const first2 = run2[0]?.ts;
  const started2 = run2.find((r) => r.event === "campaign.started")?.ts;
  const finished2 = run2.find((r) => r.event === "campaign.finished")?.ts;
  const msSince = (epoch: number, ts: string | undefined): number | null => (ts === undefined ? null : Date.parse(ts) - epoch);
  return {
    start_to_hold_ms: Math.round(marks.holdSeen - marks.firstSpawned),
    kill_to_restart_finished_ms: Math.round(marks.restartExited - marks.killStarted),
    scenario_total_ms: Math.round(marks.restartExited - marks.firstSpawned),
    first_process_spawn_to_first_log_ms: msSince(marks.firstSpawnedEpoch, first1),
    kill_confirm_ms: Math.round(marks.killConfirmed - marks.killStarted),
    restart_spawn_to_first_log_ms: msSince(marks.restartSpawnedEpoch, first2),
    restart_first_log_to_lease_held_ms: elapsed(first2, started2),
    restart_lease_held_to_finished_ms: elapsed(started2, finished2),
    restart_spawn_to_exit_ms: Math.round(marks.restartExited - marks.restartSpawned),
    first_run_step_ms: stepDurations(run1),
    restart_step_ms: stepDurations(run2),
  };
}

/** Prepares the fixture and runs the scenario while the coordinator's real log events are printed live. */
async function runScenario(scenario: Scenario, tempRoot: string): Promise<Record<string, unknown>> {
  const fixture = prepareFixture(scenario, tempRoot);
  const live = new LiveLog(fixture.stateDir, fixture.targetId);
  live.start();
  try {
    return await measureScenario(scenario, fixture, live);
  } finally {
    live.stop();
  }
}

async function measureScenario(scenario: Scenario, fixture: Fixture, live: LiveLog): Promise<Record<string, unknown>> {
  const checks: Check[] = [];
  const check: AddCheck = (name, pass, expected, actual) => {
    checks.push({ name, pass, expected, actual });
  };
  const options = coordinatorOptions(fixture);

  // ---- first run, held at the interruption point ----
  const firstSpawnedEpoch = Date.now();
  const firstSpawned = performance.now();
  const first: CoordinatorProcess = startCoordinator({ ...options, hold: scenario.hold });
  const holdEvent = await waitForLogEvent(fixture.stateDir, (r) => r.event === "drill.hold" && r.item === fixture.targetId, {
    timeoutMs: 90_000,
    process: first,
  });
  const holdSeen = performance.now();
  const beforeKillLog = readJsonl(join(fixture.stateDir, "run.jsonl")).records;
  const preKill = checkBeforeKill(scenario, fixture, beforeKillLog, check);

  // ---- kill and confirm ----
  live.note(`SIGKILL sent to coordinator pid ${first.pid}`);
  const killStarted = performance.now();
  const kill = await killAndConfirm(first);
  const killConfirmed = performance.now();
  if (kill.confirmedDead) {
    live.note("coordinator is dead");
  }
  check("coordinator process is dead after SIGKILL", kill.confirmedDead, "dead", kill.confirmedDead ? "dead" : "alive or unconfirmed");
  const orphanTerminated = terminateOrphan(childPidOf(beforeKillLog, fixture.targetId));

  // ---- snapshot, restart, measure ----
  const before = snapshotLedger(fixture.stateDir, fixture.itemIds);
  live.note("restarting with the same campaign");
  const restartSpawnedEpoch = Date.now();
  const restartSpawned = performance.now();
  const second = startCoordinator(options);
  const secondExit = await waitForExit(second, 180_000);
  const restartExited = performance.now();
  live.flush();
  const measured = checkAfterRestart(scenario, fixture, before, holdEvent.run_id, secondExit.code, check);

  const result = {
    id: scenario.id,
    name: scenario.name,
    description: scenario.description,
    hold: scenario.hold,
    pass: checks.every((c) => c.pass),
    timing: timingOf(
      { firstSpawned, holdSeen, killStarted, killConfirmed, restartSpawned, restartExited, firstSpawnedEpoch, restartSpawnedEpoch },
      measured.run1,
      measured.run2,
    ),
    kill: {
      waited_for_log_event: "drill.hold",
      held_at: { step: holdEvent.step ?? null, point: holdEvent.point ?? null },
      signal_sent: kill.signalSent,
      exit_signal: kill.exitSignal,
      exit_code: kill.exitCode,
      confirmed_dead: kill.confirmedDead,
      orphan_child_terminated: orphanTerminated,
      ...preKill,
    },
    restart: { exit_code: secondExit.code, exit_signal: secondExit.signal },
    measurements: {
      completed_items_before: measured.before.completedItems,
      completed_items_after: measured.after.completedItems,
      completed_steps_repeated: measured.reexecutedCompleted.length,
      steps_rerun: measured.rerunSteps,
      attempts_marked_unknown_on_restart: measured.unknownMarked,
      step_executed_per_item: measured.items.stepExecutedTotals,
      refs_per_item: measured.items.refsPerItem,
      effect_created_per_item: measured.items.createdPerItem,
      effects_in_ledger: measured.after.effects,
      checkpoints_per_item_before: measured.before.checkpointCounts,
      checkpoints_per_item_after: measured.after.checkpointCounts,
      final_status: measured.after.itemStatus,
      log_records_run1: measured.run1.length,
      log_records_run2: measured.run2.length,
      torn_last_line: measured.torn,
    },
    checks,
  };
  rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  return result;
}

function versions(): Record<string, string> {
  const omega = JSON.parse(
    readFileSync(join(REPO_ROOT, "node_modules", "@future-agi", "omega-core", "package.json"), "utf8"),
  ) as { version: string };
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    sqlite: process.versions.sqlite ?? "unknown",
    omega_core: omega.version,
    git: execFileSync(gitExecutable(), ["--version"], { encoding: "utf8", windowsHide: true }).trim(),
  };
}

/** Evidence must not contain absolute local paths. */
function assertNoAbsolutePaths(text: string): void {
  const match = /[A-Za-z]:\\\\|[A-Za-z]:\/[A-Za-z]|\/(?:home|Users|tmp|var|private)\//.exec(text);
  if (match !== null) {
    throw new Error(`Evidence contains an absolute path near "${match[0]}"; refusing to write it.`);
  }
}

/** Runs one scenario; an error inside it becomes a failed scenario entry instead of stopping the drill. */
async function runScenarioSafely(scenario: Scenario, tempRoot: string): Promise<Record<string, unknown>> {
  console.log(`\n== Scenario ${scenario.id}: ${scenario.description}`);
  try {
    const result = await runScenario(scenario, tempRoot);
    for (const c of result.checks as Check[]) {
      console.log(`  [${c.pass ? "PASS" : "FAIL"}] ${c.name} (expected ${c.expected}; actual ${c.actual})`);
    }
    const timing = result.timing as Record<string, unknown>;
    console.log(`  timing: start->hold ${String(timing.start_to_hold_ms)} ms, kill->restart finished ${String(timing.kill_to_restart_finished_ms)} ms`);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  [FAIL] scenario error: ${message.split("\n")[0]}`);
    return {
      id: scenario.id,
      name: scenario.name,
      pass: false,
      error: message.replaceAll(tempRoot, "<tmp>").slice(0, 600),
    };
  }
}

async function main(): Promise<number> {
  const startedAt = new Date();
  const tempRoot = mkdtempSync(join(tmpdir(), "gs-drill-"));
  const scenarios: Record<string, unknown>[] = [];
  try {
    for (const scenario of SCENARIOS) {
      scenarios.push(await runScenarioSafely(scenario, tempRoot));
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  const pass = scenarios.length === SCENARIOS.length && scenarios.every((s) => s.pass === true);
  const stamp = startedAt.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const evidence = {
    schema: 1,
    drill: "pull-the-plug",
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    versions: versions(),
    pass,
    scenarios,
  };
  assertNoAbsolutePaths(JSON.stringify(evidence, null, 2));
  const relative = `evidence/recovery/${stamp}.json`;
  writeJsonAtomic(join(REPO_ROOT, relative), evidence);
  console.log(`\nDrill ${pass ? "PASSED" : "FAILED"}; evidence written to ${relative}`);
  return pass ? 0 : 1;
}

process.exitCode = await main();
