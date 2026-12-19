import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { readJsonl } from "../src/log/jsonl.js";
import { workItemId } from "../src/store/ids.js";
import { Ledger } from "../src/store/ledger.js";
import { isTerminalCheckpoint, runCampaign, type CampaignItem } from "../src/workflow/coordinator.js";
import { parseHold } from "../src/workflow/hold.js";
import { parsePayload } from "../src/workflow/payload.js";
import { addCommit, git, makeItems, makeRepo, makeTempDir, removeDir } from "./helpers/fixture.js";

vi.setConfig({ testTimeout: 60_000 });

describe("coordinator (in process)", () => {
  let dir: string;
  let repo: string;
  let commit: string;
  let state: string;

  beforeEach(() => {
    dir = makeTempDir("coord");
    repo = join(dir, "repo");
    state = join(dir, "state");
    commit = makeRepo(repo);
  });
  afterEach(() => {
    removeDir(dir);
  });

  const events = (): ReturnType<typeof readJsonl>["records"] => readJsonl(join(state, "run.jsonl")).records;
  const countEvents = (event: string): number => events().filter((record) => record.event === event).length;

  it("runs every step of every item once, in order, and writes refs and reports", async () => {
    const items = makeItems(repo, commit, 3);
    const summary = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(summary.outcomes.map((o) => [o.key, o.outcome])).toEqual([
      ["item-1", "completed"],
      ["item-2", "completed"],
      ["item-3", "completed"],
    ]);
    const executed = events().filter((record) => record.event === "step.executed");
    expect(executed).toHaveLength(12);
    expect(executed.every((record) => record.attempt === 1)).toBe(true);
    for (const item of items) {
      const id = workItemId("c1", item.key);
      expect(git(repo, ["rev-parse", `refs/graveyard/c1/${id}`])).toBe(commit);
      const report = JSON.parse(readFileSync(join(state, "artifacts", id, "report.json"), "utf8")) as Record<string, unknown>;
      expect(report).toMatchObject({ key: item.key, commit, publish_action: "created" });
    }
    expect(countEvents("effect.created")).toBe(3);
    expect(events().filter((r) => r.event === "checkpoint.saved").length).toBeGreaterThanOrEqual(3 * 6);
  });

  it("skips completed items on a second run without executing anything", async () => {
    const items = makeItems(repo, commit, 2);
    await runCampaign({ campaignId: "c1", items, stateDir: state });
    const before = countEvents("step.executed");
    const second = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(second.outcomes.every((o) => o.outcome === "skipped")).toBe(true);
    expect(countEvents("step.executed")).toBe(before);
    expect(countEvents("item.skipped")).toBe(2);
  });

  it("finalizes an item whose latest checkpoint is terminal without running anything", async () => {
    const items = makeItems(repo, commit, 1);
    await runCampaign({ campaignId: "c1", items, stateDir: state });
    const id = workItemId("c1", "item-1");
    const ledger = Ledger.open(join(state, "ledger.sqlite"));
    try {
      // Simulate a crash after the last checkpoint was saved but before the item status was updated.
      const lease = ledger.acquireLease("c1", "test", 60_000);
      ledger.setItemStatus({ campaignId: "c1", token: lease?.token ?? 0 }, id, "running");
      ledger.releaseLease({ campaignId: "c1", token: lease?.token ?? 0 });
      const latest = ledger.latestCheckpoint(`c1:${id}`);
      expect(isTerminalCheckpoint(JSON.parse(latest?.body ?? "{}"))).toBe(true);
    } finally {
      ledger.close();
    }
    const executedBefore = countEvents("step.executed");
    const second = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(second.outcomes[0]?.outcome).toBe("finalized");
    expect(countEvents("step.executed")).toBe(executedBefore);
    expect(countEvents("item.finalized")).toBe(1);
  });

  it("resumes from the saved checkpoint and repeats only the unfinished step", async () => {
    const items = makeItems(repo, commit, 1);
    await runCampaign({ campaignId: "c1", items, stateDir: state });
    const id = workItemId("c1", "item-1");
    // Rewind: forget everything after the checkpoint that followed verify, as if killed during publish.
    const ledger = Ledger.open(join(state, "ledger.sqlite"));
    try {
      const lease = ledger.acquireLease("c1", "test", 60_000);
      const fence = { campaignId: "c1", token: lease?.token ?? 0 };
      ledger.setItemStatus(fence, id, "running");
      ledger.releaseLease(fence);
    } finally {
      ledger.close();
    }
    // Drop checkpoints after verify using a direct SQL connection.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(state, "ledger.sqlite"));
    try {
      const rows = db.prepare("SELECT seq, body FROM checkpoints WHERE thread_id = ? ORDER BY seq").all(`c1:${id}`) as { seq: number; body: string }[];
      const keep = rows.filter((row) => {
        const nodes = (JSON.parse(row.body) as { completedNodeIds: string[] }).completedNodeIds;
        return !nodes.includes("publish");
      });
      db.prepare("DELETE FROM checkpoints WHERE thread_id = ? AND seq > ?").run(`c1:${id}`, keep[keep.length - 1]?.seq ?? 0);
      db.prepare("UPDATE step_attempts SET status = 'started', ended_at = NULL WHERE item_id = ? AND step IN ('publish','report')").run(id);
    } finally {
      db.close();
    }
    const before = countEvents("step.executed");
    const second = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(second.outcomes[0]?.outcome).toBe("completed");
    const run2 = events().filter((r) => r.run_id === second.runId);
    expect(run2.some((r) => r.event === "item.resumed")).toBe(true);
    // select and verify were completed and are not executed again; publish and report did not
    // lose their result.json, so their finished work is adopted rather than redone.
    expect(run2.filter((r) => r.event === "step.executed")).toHaveLength(0);
    expect(run2.filter((r) => r.event === "attempt.adopted").map((r) => r.step)).toEqual(["publish", "report"]);
    expect(countEvents("step.executed")).toBe(before);
    expect(git(repo, ["for-each-ref", "refs/graveyard/c1/"]).split("\n")).toHaveLength(1);
  });

  it("discards an attempt without a complete result.json and repeats only that step", async () => {
    const items = makeItems(repo, commit, 1);
    await runCampaign({ campaignId: "c1", items, stateDir: state });
    const id = workItemId("c1", "item-1");
    const { DatabaseSync } = await import("node:sqlite");
    // Verify's result.json is gone and its attempt is open: the attempt is incomplete.
    unlinkSync(join(state, "artifacts", id, "verify-1", "result.json"));
    const db = new DatabaseSync(join(state, "ledger.sqlite"));
    try {
      db.prepare("UPDATE step_attempts SET status = 'started', ended_at = NULL WHERE item_id = ? AND step = 'verify'").run(id);
      db.prepare("DELETE FROM checkpoints WHERE thread_id = ? AND body LIKE '%\"completedNodeIds\":[\"input\",\"select\",\"verify\"%'").run(`c1:${id}`);
      const kept = db.prepare("SELECT body FROM checkpoints WHERE thread_id = ? ORDER BY seq").all(`c1:${id}`) as { body: string }[];
      // keep only checkpoints up to the one after select
      const upToSelect = kept.filter((row) => !(JSON.parse(row.body) as { completedNodeIds: string[] }).completedNodeIds.includes("verify"));
      expect(upToSelect.length).toBeGreaterThan(0);
      db.prepare("DELETE FROM checkpoints WHERE thread_id = ? AND body NOT LIKE '%\"nextNodeIds\":[\"verify\"]%' AND body LIKE '%\"verify\"%'").run(`c1:${id}`);
      db.prepare("UPDATE work_items SET status = 'running' WHERE id = ?").run(id);
    } finally {
      db.close();
    }
    const ledger = Ledger.open(join(state, "ledger.sqlite"), { readOnly: true });
    let latest: { nextNodeIds: string[] };
    try {
      latest = JSON.parse(ledger.latestCheckpoint(`c1:${id}`)?.body ?? "{}") as { nextNodeIds: string[] };
    } finally {
      ledger.close();
    }
    expect(latest.nextNodeIds).toEqual(["verify"]);
    const second = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(second.outcomes[0]?.outcome).toBe("completed");
    const run2 = events().filter((r) => r.run_id === second.runId);
    expect(run2.filter((r) => r.event === "attempt.discarded").map((r) => r.step)).toEqual(["verify"]);
    expect(run2.filter((r) => r.event === "step.executed").map((r) => [r.step, r.attempt])).toContainEqual(["verify", 2]);
    expect(run2.filter((r) => r.event === "step.executed").some((r) => r.step === "select")).toBe(false);
    expect(existsSync(join(state, "artifacts", id, "verify-2", "result.json"))).toBe(true);
  });

  it("does not stop the other items when one item fails", async () => {
    const items = makeItems(repo, commit, 3);
    const broken: CampaignItem = {
      key: "item-2",
      payload: { verify: { argv: [process.execPath, "-e", "process.exit(3)"], timeoutMs: 60_000 }, publish: { repoPath: repo, commit } },
    };
    const summary = await runCampaign({ campaignId: "c1", items: [items[0] as CampaignItem, broken, items[2] as CampaignItem], stateDir: state });
    expect(summary.outcomes.map((o) => o.outcome)).toEqual(["completed", "parked", "completed"]);
    expect(summary.outcomes[1]?.error).toMatch(/Verification failed/);
    expect(git(repo, ["for-each-ref", "refs/graveyard/c1/"]).split("\n")).toHaveLength(2);
  });

  it("fails an item with an invalid payload at select and continues", async () => {
    const good = makeItems(repo, commit, 1)[0] as CampaignItem;
    const summary = await runCampaign({
      campaignId: "c1",
      items: [{ key: "bad", payload: { verify: { argv: "echo hi" } } }, good],
      stateDir: state,
    });
    expect(summary.outcomes.map((o) => o.outcome)).toEqual(["parked", "completed"]);
    expect(summary.outcomes[0]?.error).toMatch(/Invalid payload/);
  });

  it("fails verification on timeout and does not publish", async () => {
    const item: CampaignItem = {
      key: "slow",
      payload: { verify: { argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"], timeoutMs: 400 }, publish: { repoPath: repo, commit } },
    };
    const summary = await runCampaign({ campaignId: "c1", items: [item], stateDir: state });
    expect(summary.outcomes[0]?.outcome).toBe("parked");
    expect(git(repo, ["for-each-ref", "refs/graveyard/c1/"])).toBe("");
  });

  it("parks an item whose ref already points to another commit, and keeps it parked", async () => {
    const other = addCommit(repo, "other.txt");
    const items = makeItems(repo, commit, 2);
    const id = workItemId("c1", "item-1");
    git(repo, ["update-ref", `refs/graveyard/c1/${id}`, other]);
    const summary = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(summary.outcomes.map((o) => o.outcome)).toEqual(["parked", "completed"]);
    expect(git(repo, ["rev-parse", `refs/graveyard/c1/${id}`])).toBe(other);
    expect(countEvents("effect.conflict")).toBe(1);
    const again = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(again.outcomes.map((o) => o.outcome)).toEqual(["skipped", "skipped"]);
    expect(events().find((r) => r.event === "item.skipped" && r.item === id)?.reason).toBe("parked");
  });

  it("reuses a ref that already points to the expected commit", async () => {
    const items = makeItems(repo, commit, 1);
    const id = workItemId("c1", "item-1");
    git(repo, ["update-ref", `refs/graveyard/c1/${id}`, commit]);
    const summary = await runCampaign({ campaignId: "c1", items, stateDir: state });
    expect(summary.outcomes[0]?.outcome).toBe("completed");
    expect(countEvents("effect.reused")).toBe(1);
    expect(countEvents("effect.created")).toBe(0);
  });

  it("refuses to run while a live owner holds the lease", async () => {
    const { hostname } = await import("node:os");
    const ledger = Ledger.open(join(state, "ledger.sqlite"));
    ledger.ensureCampaign("c1");
    // Owner on another host: cannot be proven dead, so its unexpired lease must be honoured.
    ledger.acquireLease("c1", `${hostname()}-other:1:run`, 60_000);
    ledger.close();
    await expect(
      runCampaign({ campaignId: "c1", items: makeItems(repo, commit, 1), stateDir: state, leaseWaitMs: 300 }),
    ).rejects.toThrow(/leased by a live owner/);
  });

  it("takes over the lease of a dead local owner at once", async () => {
    const { hostname } = await import("node:os");
    const ledger = Ledger.open(join(state, "ledger.sqlite"));
    ledger.ensureCampaign("c1");
    ledger.acquireLease("c1", `${hostname()}:2147483646:run`, 60_000);
    ledger.close();
    const summary = await runCampaign({ campaignId: "c1", items: makeItems(repo, commit, 1), stateDir: state });
    expect(summary.outcomes[0]?.outcome).toBe("completed");
  });

  it("marks attempts left open by a dead run as unknown and logs it", async () => {
    const items = makeItems(repo, commit, 1);
    await runCampaign({ campaignId: "c1", items, stateDir: state });
    const id = workItemId("c1", "item-1");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(state, "ledger.sqlite"));
    try {
      db.prepare("UPDATE step_attempts SET status = 'started' WHERE item_id = ? AND step = 'report'").run(id);
    } finally {
      db.close();
    }
    const second = await runCampaign({ campaignId: "c1", items, stateDir: state });
    const unknown = events().filter((r) => r.run_id === second.runId && r.event === "attempt.unknown");
    expect(unknown.map((r) => r.step)).toEqual(["report"]);
  });
});

describe("hold and payload parsing", () => {
  it("parses holds, with and without an item key", () => {
    expect(parseHold("verify:running")).toEqual({ step: "verify", point: "running" });
    expect(parseHold("publish:after-effect:item-2")).toEqual({ step: "publish", point: "after-effect", itemKey: "item-2" });
    expect(parseHold("select:before-effect:a:b")).toEqual({ step: "select", point: "before-effect", itemKey: "a:b" });
  });

  it("rejects invalid holds", () => {
    expect(() => parseHold("nope:running")).toThrow(/step/);
    expect(() => parseHold("verify:sometime")).toThrow(/point/);
    expect(() => parseHold("publish:running")).toThrow(/only for the verify/);
    expect(() => parseHold("verify")).toThrow();
    expect(() => parseHold("verify:running:")).toThrow(/empty item key/);
  });

  it("validates payloads and reports every problem", () => {
    const ok = parsePayload({ verify: { argv: ["node", "-v"], timeoutMs: 1000 }, publish: { repoPath: "r", commit: "abcdef1" } });
    expect(ok.ok).toBe(true);
    const bad = parsePayload({ verify: { argv: "node -v", timeoutMs: 0, cwd: "" }, publish: { repoPath: "", commit: "xyz" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toHaveLength(5);
    }
    expect(parsePayload(null).ok).toBe(false);
    expect(parsePayload({}).ok).toBe(false);
  });
});

describe("cli", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("cli");
  });
  afterEach(() => {
    removeDir(dir);
  });

  const env = (): NodeJS.ProcessEnv => ({ ...process.env, GRAVEYARD_WORK_ROOT: dir });

  const capture = (): { io: { out: (t: string) => void; err: (t: string) => void }; out: string[]; err: string[] } => {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { out: (t) => out.push(t), err: (t) => err.push(t) }, out, err };
  };

  it("runs a campaign and reports its status", async () => {
    const repo = join(dir, "repo");
    const commit = makeRepo(repo);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "items.json"), JSON.stringify(makeItems(repo, commit, 2)));
    const run = capture();
    expect(await main(["run", "--campaign", "cli1", "--items", "items.json", "--state", "state"], run.io, env())).toBe(0);
    expect(JSON.parse(run.out.join("")).outcomes).toHaveLength(2);
    const status = capture();
    expect(await main(["status", "--state", "state"], status.io, env())).toBe(0);
    const report = JSON.parse(status.out.join("")) as { campaigns: { counts: { completed: number } }[]; log: { tornLastLine: boolean } };
    expect(report.campaigns[0]?.counts.completed).toBe(2);
    expect(report.log.tornLastLine).toBe(false);
  });

  it("returns exit code 1 when an item fails", async () => {
    const repo = join(dir, "repo");
    const commit = makeRepo(repo);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "items.json"), JSON.stringify([{ key: "bad", payload: {} }, ...makeItems(repo, commit, 1)]));
    const run = capture();
    expect(await main(["run", "--campaign", "cli2", "--items", "items.json", "--state", "state"], run.io, env())).toBe(1);
  });

  it("refuses --items and --state that are paths, not names inside the work root", async () => {
    const outside = capture();
    const absolute = join(dir, "items.json");
    expect(await main(["run", "--campaign", "x", "--items", absolute, "--state", "state"], outside.io, env())).toBe(2);
    expect(await main(["run", "--campaign", "x", "--items", "../items.json", "--state", "state"], outside.io, env())).toBe(2);
    expect(await main(["run", "--campaign", "x", "--items", "items.json", "--state", "-state"], outside.io, env())).toBe(2);
    expect(await main(["status", "--state", join(dir, "state")], outside.io, env())).toBe(2);
    expect(outside.err.join("")).toMatch(/Invalid name/);
  });

  it("rejects bad usage with exit code 2", async () => {
    const a = capture();
    expect(await main([], a.io)).toBe(2);
    expect(await main(["run", "--campaign", "x"], a.io)).toBe(2);
    expect(await main(["run", "--campaign", "bad id!", "--items", "i", "--state", "s"], a.io, env())).toBe(2);
    expect(await main(["status", "--state", "missing"], a.io, env())).toBe(2);
    expect(await main(["run", "--campaign", "x", "--items", "i", "--state", "s", "--hold", "bogus"], a.io, env())).toBe(2);
    expect(await main(["run", "--bogus"], a.io)).toBe(2);
  });
});
