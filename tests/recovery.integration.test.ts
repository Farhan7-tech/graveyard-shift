import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJsonl } from "../src/log/jsonl.js";
import { workItemId } from "../src/store/ids.js";
import { Ledger } from "../src/store/ledger.js";
import {
  isAlive,
  killAndConfirm,
  startCoordinator,
  waitForExit,
  waitForLogEvent,
} from "../scripts/lib/coordinator-process.js";
import { git, makeItems, makeRepo, makeTempDir, removeDir } from "./helpers/fixture.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

vi.setConfig({ testTimeout: 60_000 });

describe("recovery: the real coordinator process is killed with SIGKILL during verify", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("recovery");
  });
  afterEach(() => {
    removeDir(dir);
  });

  it("restarts, repeats only verify, and ends with exactly one ref per item", { timeout: 180_000 }, async () => {
    const repo = join(dir, "repo");
    const state = join(dir, "state");
    const commit = makeRepo(repo);
    const items = makeItems(repo, commit, 3, 200);
    // item-2's verify child runs long enough to still be running when its coordinator is killed.
    items[1] = {
      key: "item-2",
      payload: {
        verify: { argv: [process.execPath, "-e", 'setTimeout(() => console.log("slow"), 6000)'], timeoutMs: 60_000 },
        publish: { repoPath: repo, commit },
      },
    };
    const itemsFile = join(dir, "items.json");
    writeFileSync(itemsFile, JSON.stringify(items));
    const ids = Object.fromEntries(items.map((item) => [item.key, workItemId("it", item.key)]));

    const names = { repoRoot: REPO_ROOT, workRoot: dir, campaign: "it", itemsName: "items.json", stateName: "state" };
    const first = startCoordinator({ ...names, hold: "verify:running:item-2" });
    const hold = await waitForLogEvent(state, (r) => r.event === "drill.hold", { timeoutMs: 90_000, process: first });
    expect(hold.item).toBe(ids["item-2"]);
    const childStarted = readJsonl(join(state, "run.jsonl")).records.find((r) => r.event === "verify.child.started" && r.item === ids["item-2"]);
    const childPid = Number(childStarted?.child_pid);
    expect(childPid).toBeGreaterThan(0);
    expect(isAlive(childPid)).toBe(true);

    const kill = await killAndConfirm(first);
    expect(kill.confirmedDead).toBe(true);
    expect(kill.exitSignal === "SIGKILL" || kill.exitCode !== 0).toBe(true);
    if (isAlive(childPid)) {
      process.kill(childPid, "SIGKILL"); // the orphaned child; clean it up
    }

    const second = startCoordinator(names);
    expect((await waitForExit(second, 150_000)).code).toBe(0);

    const records = readJsonl(join(state, "run.jsonl")).records;
    const firstRun = hold.run_id;
    // No step that had completed before the kill ran again.
    const ledger = Ledger.open(join(state, "ledger.sqlite"), { readOnly: true });
    try {
      for (const item of ledger.listItems("it")) {
        expect(item.status).toBe("completed");
        for (const attempt of ledger.listAttempts(item.id)) {
          const executions = records.filter((r) => r.event === "step.executed" && r.item === item.id && r.step === attempt.step);
          const completedExecutions = executions.filter((r) => ledger.listAttempts(item.id, attempt.step).some((a) => a.attempt === r.attempt && a.status === "completed"));
          expect(completedExecutions.length).toBeLessThanOrEqual(1);
        }
      }
    } finally {
      ledger.close();
    }
    const repeated = records.filter((r) => r.event === "step.executed" && r.attempt === 2);
    expect(repeated.map((r) => [r.item, r.step])).toEqual([[ids["item-2"], "verify"]]);
    expect(records.filter((r) => r.run_id !== firstRun && r.event === "step.executed" && r.item === ids["item-1"])).toHaveLength(0);
    expect(records.filter((r) => r.run_id !== firstRun && r.event === "attempt.unknown").map((r) => r.step)).toEqual(["verify"]);
    // Exactly one ref per item, all at the fixture commit.
    const refs = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/graveyard/it/"]).split("\n");
    expect(refs.sort()).toEqual(Object.values(ids).map((id) => `refs/graveyard/it/${id} ${commit}`).sort());
    expect(records.filter((r) => r.event === "effect.created")).toHaveLength(3);
    // The log stayed valid JSONL.
    expect(readJsonl(join(state, "run.jsonl")).tornLastLine).toBe(false);
    expect(readFileSync(join(state, "artifacts", ids["item-2"] ?? "", "report.json"), "utf8")).toContain('"attempts"');
  });
});
