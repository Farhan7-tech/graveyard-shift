/**
 * Recovery drill ("pull the plug"). For each of three interruption points it starts the real
 * coordinator as a separate OS process, waits for the real log event, kills it abruptly,
 * restarts it with the same campaign and measures what happened from the run log, the ledger
 * and Git. Nothing is hardcoded: every number comes from those three sources.
 *
 * Usage: npm run drill
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { readJsonl, type LogRecord } from "../src/log/jsonl.js";
import { workItemId } from "../src/store/ids.js";
import { Ledger, type StepAttempt } from "../src/store/ledger.js";
import {
  isAlive,
  killAndConfirm,
  startCoordinator,
  waitForExit,
  waitForLogEvent,
} from "./lib/coordinator-process.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CAMPAIGN = "drill";
const ITEM_KEYS = ["item-1", "item-2", "item-3"] as const;
const TARGET_KEY = "item-2";
const STEPS = ["select", "verify", "publish", "report"] as const;

interface Scenario {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly hold: string;
  /** Step expected to be the only one repeated after the restart. */
  readonly interruptedStep: (typeof STEPS)[number];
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

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function makeRepo(repo: string): string {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--quiet", repo], { windowsHide: true });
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
        latest === undefined ? [] : ((JSON.parse(latest.body) as { completedNodeIds: string[] }).completedNodeIds);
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

async function runScenario(scenario: Scenario, tempRoot: string): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tempRoot, `scenario-${scenario.id}-`));
  const stateDir = join(dir, "state");
  const repo = join(dir, "repo");
  const itemsFile = join(dir, "items.json");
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
  writeFileSync(itemsFile, JSON.stringify(items, null, 2));
  const targetId = itemIds[TARGET_KEY] ?? "";
  const checks: Check[] = [];
  const check = (name: string, pass: boolean, expected: string, actual: string): void => {
    checks.push({ name, pass, expected, actual });
  };

  // ---- first run, held at the interruption point ----
  const first = startCoordinator({ repoRoot: REPO_ROOT, campaign: CAMPAIGN, itemsFile, stateDir, hold: scenario.hold });
  const holdEvent = await waitForLogEvent(stateDir, (r) => r.event === "drill.hold" && r.item === targetId, {
    timeoutMs: 90_000,
    process: first,
  });
  const firstRunId = holdEvent.run_id;
  const beforeKillLog = readJsonl(join(stateDir, "run.jsonl")).records;
  const preKill: Record<string, unknown> = {};
  if (scenario.id === "A") {
    const saved = beforeKillLog.some((r) => r.event === "checkpoint.saved" && r.item === targetId && r.step === "select");
    const live = snapshotLedger(stateDir, itemIds);
    check("select checkpoint of item 2 saved before the kill", saved && (live.latestCheckpointNodes[TARGET_KEY] ?? []).includes("select"), "saved", saved ? "saved" : "missing");
    check("verify of item 2 not finished at the kill", !(live.latestCheckpointNodes[TARGET_KEY] ?? []).includes("verify"), "not finished", "not finished");
  } else if (scenario.id === "B") {
    const started = beforeKillLog.find((r) => r.event === "verify.child.started" && r.item === targetId);
    const childPid = typeof started?.child_pid === "number" ? started.child_pid : -1;
    const alive = childPid > 0 && isAlive(childPid);
    preKill.childPidRecorded = childPid > 0;
    preKill.childAliveAtKill = alive;
    check("verify child of item 2 was running at the kill", alive, "child pid recorded and alive", alive ? "alive" : "not alive");
  } else {
    const refsNow = listRefs(repo).get(targetId) ?? [];
    const live = snapshotLedger(stateDir, itemIds);
    check("ref of item 2 existed at the kill", refsNow.length === 1, "1 ref", `${refsNow.length} refs`);
    check(
      "publish checkpoint of item 2 not saved at the kill",
      !(live.latestCheckpointNodes[TARGET_KEY] ?? []).includes("publish"),
      "no publish checkpoint",
      (live.latestCheckpointNodes[TARGET_KEY] ?? []).includes("publish") ? "saved" : "none",
    );
  }

  // ---- kill and confirm ----
  const childPidToClean = (() => {
    const started = beforeKillLog.find((r) => r.event === "verify.child.started" && r.item === targetId);
    return typeof started?.child_pid === "number" ? started.child_pid : undefined;
  })();
  const kill = await killAndConfirm(first);
  check("coordinator process is dead after SIGKILL", kill.confirmedDead, "dead", kill.confirmedDead ? "dead" : "alive or unconfirmed");
  let orphanTerminated = false;
  if (childPidToClean !== undefined && isAlive(childPidToClean)) {
    // The orphaned verify child outlives its coordinator; stop it so the drill leaves nothing behind.
    try {
      process.kill(childPidToClean, "SIGKILL");
      orphanTerminated = true;
    } catch {
      orphanTerminated = false;
    }
  }

  // ---- snapshot, restart, measure ----
  const before = snapshotLedger(stateDir, itemIds);
  const second = startCoordinator({ repoRoot: REPO_ROOT, campaign: CAMPAIGN, itemsFile, stateDir });
  const secondExit = await waitForExit(second, 180_000);
  check("restart exits with code 0", secondExit.code === 0, "exit code 0", `exit code ${String(secondExit.code)}`);

  const logRead = readJsonl(join(stateDir, "run.jsonl"));
  const all = logRead.records;
  const run1 = all.filter((r) => r.run_id === firstRunId);
  const run2 = all.filter((r) => r.run_id !== firstRunId);
  const after = snapshotLedger(stateDir, itemIds);
  const refs = listRefs(repo);

  const completedBefore = before.completedItems;
  const completedAfter = after.completedItems;
  check(
    "items completed before the kill stay completed with the same ids",
    completedBefore.every((key) => completedAfter.includes(key)),
    "completed-before is a subset of completed-after",
    `before=[${completedBefore.join(",")}] after=[${completedAfter.join(",")}]`,
  );
  const reexecutedCompleted = run2.filter(
    (r) => r.event === "step.executed" && before.completedAttempts.some((c) => itemIds[c.item] === r.item && c.step === r.step),
  );
  check("completed steps repeated", reexecutedCompleted.length === 0, "0", String(reexecutedCompleted.length));
  const rerunSteps = STEPS.flatMap((step) =>
    ITEM_KEYS.filter((key) => {
      const id = itemIds[key] ?? "";
      return countBy(run1, "step.executed", step, id) > 0 && countBy(run2, "step.executed", step, id) > 0;
    }).map((key) => `${key}:${step}`),
  );
  const expectedRerun = `${TARGET_KEY}:${scenario.interruptedStep}`;
  check("only the interrupted step ran again", rerunSteps.length === 1 && rerunSteps[0] === expectedRerun, expectedRerun, rerunSteps.join(",") || "none");
  const stepExecutedTotals: Record<string, Record<string, number>> = {};
  const refsPerItem: Record<string, number> = {};
  const createdPerItem: Record<string, number> = {};
  for (const key of ITEM_KEYS) {
    const id = itemIds[key] ?? "";
    stepExecutedTotals[key] = Object.fromEntries(STEPS.map((step) => [step, countBy(all, "step.executed", step, id)]));
    refsPerItem[key] = (refs.get(id) ?? []).length;
    createdPerItem[key] = all.filter((r) => r.event === "effect.created" && r.item === id).length;
    check(`refs for ${key}`, refsPerItem[key] === 1 && (refs.get(id) ?? [])[0] === commit, "exactly 1 ref at the expected commit", `${refsPerItem[key]} ref(s)`);
    check(`effect.created events for ${key}`, createdPerItem[key] === 1, "1", String(createdPerItem[key]));
    check(`report written for ${key}`, existsSync(join(stateDir, "artifacts", id, "report.json")), "report.json present", "checked on disk");
  }
  const finalStatus = after.itemStatus;
  check(
    "all items completed after the restart",
    ITEM_KEYS.every((key) => finalStatus[key] === "completed"),
    "completed x3",
    ITEM_KEYS.map((key) => `${key}=${finalStatus[key] ?? "missing"}`).join(","),
  );
  const unknownMarked = run2.filter((r) => r.event === "attempt.unknown").map((r) => `${String(r.step)}#${String(r.attempt)}`);
  check("the attempt left open by the dead run was marked unknown", unknownMarked.length >= 1, ">= 1 attempt.unknown", unknownMarked.join(",") || "none");
  check("run log has no torn or corrupt line after the restart", !logRead.tornLastLine && logRead.corruptLines <= 1, "no torn tail, at most one cut line", `torn=${String(logRead.tornLastLine)} corrupt=${logRead.corruptLines}`);

  const result = {
    id: scenario.id,
    name: scenario.name,
    description: scenario.description,
    hold: scenario.hold,
    pass: checks.every((c) => c.pass),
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
      completed_items_before: completedBefore,
      completed_items_after: completedAfter,
      completed_steps_repeated: reexecutedCompleted.length,
      steps_rerun: rerunSteps,
      attempts_marked_unknown_on_restart: unknownMarked,
      step_executed_per_item: stepExecutedTotals,
      refs_per_item: refsPerItem,
      effect_created_per_item: createdPerItem,
      effects_in_ledger: after.effects,
      checkpoints_per_item_before: before.checkpointCounts,
      checkpoints_per_item_after: after.checkpointCounts,
      final_status: finalStatus,
      log_records_run1: run1.length,
      log_records_run2: run2.length,
      torn_last_line: logRead.tornLastLine,
    },
    checks,
  };
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
    git: execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim(),
  };
}

/** Evidence must not contain absolute local paths. */
function assertNoAbsolutePaths(text: string): void {
  const match = /[A-Za-z]:\\\\|[A-Za-z]:\/[A-Za-z]|\/(?:home|Users|tmp|var|private)\//.exec(text);
  if (match !== null) {
    throw new Error(`Evidence contains an absolute path near "${match[0]}"; refusing to write it.`);
  }
}

async function main(): Promise<number> {
  const startedAt = new Date();
  const tempRoot = mkdtempSync(join(tmpdir(), "gs-drill-"));
  const scenarios: Record<string, unknown>[] = [];
  try {
    for (const scenario of SCENARIOS) {
      console.log(`\n== Scenario ${scenario.id}: ${scenario.description}`);
      try {
        const result = await runScenario(scenario, tempRoot);
        scenarios.push(result);
        for (const c of result.checks as Check[]) {
          console.log(`  [${c.pass ? "PASS" : "FAIL"}] ${c.name} (expected ${c.expected}; actual ${c.actual})`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(`  [FAIL] scenario error: ${message.split("\n")[0]}`);
        scenarios.push({
          id: scenario.id,
          name: scenario.name,
          pass: false,
          error: message.replaceAll(tempRoot, "<tmp>").slice(0, 600),
        });
      }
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
  const text = JSON.stringify(evidence, null, 2);
  assertNoAbsolutePaths(text);
  const relative = `evidence/recovery/${stamp}.json`;
  writeJsonAtomic(join(REPO_ROOT, relative), evidence);
  console.log(`\nDrill ${pass ? "PASSED" : "FAILED"}; evidence written to ${relative}`);
  return pass ? 0 : 1;
}

process.exitCode = await main();
