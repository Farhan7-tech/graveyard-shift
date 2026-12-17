import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workItemId } from "../src/store/ids.js";
import { Ledger, PayloadConflictError, StaleLeaseError, type Fence } from "../src/store/ledger.js";
import { makeTempDir, removeDir } from "./helpers/fixture.js";

describe("Ledger", () => {
  let dir: string;
  let path: string;
  let ledger: Ledger;
  let clock: number;
  let fence: Fence;

  const open = (): Ledger => Ledger.open(path, { now: () => clock });
  const lease = (owner = "owner-a"): Fence => {
    const taken = ledger.acquireLease("camp", owner, 1000);
    if (taken === undefined) {
      throw new Error("lease not acquired");
    }
    return { campaignId: taken.campaignId, token: taken.token };
  };

  beforeEach(() => {
    dir = makeTempDir("ledger");
    path = join(dir, "ledger.sqlite");
    clock = 1_000_000;
    ledger = open();
    ledger.ensureCampaign("camp");
    fence = lease();
  });
  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // already closed by the test
    }
    removeDir(dir);
  });

  it("opens in WAL mode with synchronous=FULL and foreign keys on", () => {
    expect(ledger.pragmas()).toEqual({ journalMode: "wal", synchronous: 2, foreignKeys: 1 });
  });

  describe("enqueue", () => {
    it("is idempotent and keeps stable ids and order", () => {
      const first = ledger.enqueue(fence, "a", { n: 1 });
      const second = ledger.enqueue(fence, "b", { n: 2 });
      const again = ledger.enqueue(fence, "a", { n: 1 });
      expect(first.created).toBe(true);
      expect(second.created).toBe(true);
      expect(again.created).toBe(false);
      expect(again.item.id).toBe(first.item.id);
      expect(first.item.id).toBe(workItemId("camp", "a"));
      expect(ledger.listItems("camp").map((item) => item.key)).toEqual(["a", "b"]);
    });

    it("keeps the status of an item enqueued again", () => {
      const { item } = ledger.enqueue(fence, "a", { n: 1 });
      ledger.setItemStatus(fence, item.id, "completed");
      expect(ledger.enqueue(fence, "a", { n: 1 }).item.status).toBe("completed");
    });

    it("treats payloads with a different key order as the same payload", () => {
      ledger.enqueue(fence, "a", { x: 1, y: 2 });
      expect(ledger.enqueue(fence, "a", { y: 2, x: 1 }).created).toBe(false);
    });

    it("rejects a different payload for an existing key", () => {
      ledger.enqueue(fence, "a", { n: 1 });
      expect(() => ledger.enqueue(fence, "a", { n: 2 })).toThrow(PayloadConflictError);
    });
  });

  describe("reopening", () => {
    it("keeps items, checkpoints, attempts and effects after close and reopen", () => {
      const { item } = ledger.enqueue(fence, "a", { n: 1 });
      ledger.setItemStatus(fence, item.id, "running");
      ledger.saveCheckpoint(fence, `camp:${item.id}`, "cp1", '{"x":1}');
      ledger.saveCheckpoint(fence, `camp:${item.id}`, "cp2", '{"x":2}');
      const attempt = ledger.beginAttempt(fence, item.id, "verify", 4242);
      ledger.setAttemptChildPid(fence, item.id, "verify", attempt, 777);
      ledger.completeAttempt(fence, item.id, "verify", attempt, { evidencePath: "artifacts/x/result.json", outputHash: "abc" });
      ledger.recordEffectIntended(fence, "git-ref:r", "git-ref");
      ledger.confirmEffect(fence, "git-ref:r", "r@c");
      ledger.close();

      ledger = open();
      expect(ledger.getItem(item.id)?.status).toBe("running");
      expect(ledger.latestCheckpoint(`camp:${item.id}`)?.checkpointId).toBe("cp2");
      expect(ledger.countCheckpoints(`camp:${item.id}`)).toBe(2);
      expect(ledger.listAttempts(item.id, "verify")).toEqual([
        expect.objectContaining({ attempt: 1, status: "completed", pid: 4242, childPid: 777, outputHash: "abc" }),
      ]);
      expect(ledger.getEffect("git-ref:r")).toEqual(expect.objectContaining({ status: "confirmed", reference: "r@c" }));
      expect(ledger.currentLease("camp")?.token).toBe(fence.token);
    });

    it("reads a database read-only", () => {
      ledger.enqueue(fence, "a", { n: 1 });
      const reader = Ledger.open(path, { readOnly: true });
      try {
        expect(reader.listItems("camp")).toHaveLength(1);
        expect(() => reader.setItemStatus(fence, workItemId("camp", "a"), "failed")).toThrow();
      } finally {
        reader.close();
      }
    });
  });

  describe("leases and fencing", () => {
    it("refuses a second owner while the lease is live", () => {
      expect(ledger.acquireLease("camp", "owner-b", 1000)).toBeUndefined();
    });

    it("lets the same owner and an expired lease be taken again with a higher token", () => {
      const same = ledger.acquireLease("camp", "owner-a", 1000);
      expect(same?.token).toBe(fence.token + 1);
      clock += 5000;
      const other = ledger.acquireLease("camp", "owner-b", 1000);
      expect(other?.token).toBe(fence.token + 2);
    });

    it("lets a live lease be taken over when the owner is known to be gone", () => {
      const taken = ledger.acquireLease("camp", "owner-b", 1000, (current) => current === "owner-a");
      expect(taken?.token).toBe(fence.token + 1);
    });

    it("rejects every kind of write from a stale owner", () => {
      const { item } = ledger.enqueue(fence, "a", { n: 1 });
      clock += 5000;
      const newer = ledger.acquireLease("camp", "owner-b", 1000);
      expect(newer).toBeDefined();
      const stale = fence;
      expect(() => ledger.enqueue(stale, "b", {})).toThrow(StaleLeaseError);
      expect(() => ledger.setItemStatus(stale, item.id, "failed")).toThrow(StaleLeaseError);
      expect(() => ledger.saveCheckpoint(stale, "t", "cp", "{}")).toThrow(StaleLeaseError);
      expect(() => ledger.beginAttempt(stale, item.id, "select", 1)).toThrow(StaleLeaseError);
      expect(() => ledger.completeAttempt(stale, item.id, "select", 1, { evidencePath: "p", outputHash: "h" })).toThrow(StaleLeaseError);
      expect(() => ledger.markStartedAttemptsUnknown(stale)).toThrow(StaleLeaseError);
      expect(() => ledger.recordEffectIntended(stale, "k", "git-ref")).toThrow(StaleLeaseError);
      expect(() => ledger.confirmEffect(stale, "k", "r")).toThrow(StaleLeaseError);
      expect(() => ledger.renewLease(stale, 1000)).toThrow(StaleLeaseError);
      expect(() => ledger.releaseLease(stale)).toThrow(StaleLeaseError);
      // nothing from the stale owner was stored
      expect(ledger.listItems("camp")).toHaveLength(1);
      expect(ledger.getItem(item.id)?.status).toBe("queued");
      expect(ledger.getEffect("k")).toBeUndefined();
      expect(ledger.countCheckpoints("t")).toBe(0);
    });

    it("lets the current owner write and renew", () => {
      const renewed = ledger.renewLease(fence, 9000);
      expect(renewed.expiresAt).toBe(clock + 9000);
      expect(() => ledger.enqueue(fence, "a", {})).not.toThrow();
    });

    it("rejects a stale owner through a second connection to the same file", () => {
      const second = open();
      try {
        clock += 5000;
        const newer = second.acquireLease("camp", "owner-b", 1000);
        expect(newer?.token).toBe(fence.token + 1);
        expect(() => ledger.enqueue(fence, "late", {})).toThrow(StaleLeaseError);
      } finally {
        second.close();
      }
    });

    it("released lease can be acquired at once", () => {
      ledger.releaseLease(fence);
      expect(ledger.acquireLease("camp", "owner-b", 1000)?.token).toBe(fence.token + 1);
    });
  });

  describe("step attempts", () => {
    it("numbers attempts per step and marks unfinished ones unknown", () => {
      const { item } = ledger.enqueue(fence, "a", {});
      expect(ledger.beginAttempt(fence, item.id, "verify", 1)).toBe(1);
      expect(ledger.beginAttempt(fence, item.id, "select", 1)).toBe(1);
      ledger.completeAttempt(fence, item.id, "select", 1, { evidencePath: "p", outputHash: "h" });
      const changed = ledger.markStartedAttemptsUnknown(fence);
      expect(changed.map((attempt) => [attempt.step, attempt.attempt, attempt.status])).toEqual([["verify", 1, "unknown"]]);
      expect(ledger.beginAttempt(fence, item.id, "verify", 2)).toBe(2);
      expect(ledger.latestCompletedAttempt(item.id, "select")?.outputHash).toBe("h");
      expect(ledger.latestCompletedAttempt(item.id, "verify")).toBeUndefined();
    });

    it("marks a single attempt unknown only while it is started", () => {
      const { item } = ledger.enqueue(fence, "a", {});
      const done = ledger.beginAttempt(fence, item.id, "select", 1);
      ledger.completeAttempt(fence, item.id, "select", done, { evidencePath: "p", outputHash: "h" });
      ledger.markAttemptUnknown(fence, item.id, "select", done);
      expect(ledger.listAttempts(item.id, "select")[0]?.status).toBe("completed");
      const open1 = ledger.beginAttempt(fence, item.id, "verify", 1);
      ledger.markAttemptUnknown(fence, item.id, "verify", open1);
      expect(ledger.listAttempts(item.id, "verify")[0]?.status).toBe("unknown");
    });
  });

  describe("checkpoints and effects", () => {
    it("stores a checkpoint id once and returns the latest by save order", () => {
      expect(ledger.saveCheckpoint(fence, "t", "cp1", "one")).toBe(true);
      expect(ledger.saveCheckpoint(fence, "t", "cp1", "again")).toBe(false);
      ledger.saveCheckpoint(fence, "t", "cp2", "two");
      expect(ledger.latestCheckpoint("t")?.body).toBe("two");
      expect(ledger.latestCheckpoint("other")).toBeUndefined();
    });

    it("keeps an existing effect status when intended is recorded again", () => {
      ledger.recordEffectIntended(fence, "k", "git-ref");
      ledger.confirmEffect(fence, "k", "ref");
      expect(ledger.recordEffectIntended(fence, "k", "git-ref").status).toBe("confirmed");
      expect(() => ledger.confirmEffect(fence, "missing", "x")).toThrow();
    });
  });

  it("counts item statuses", () => {
    const a = ledger.enqueue(fence, "a", {}).item;
    ledger.enqueue(fence, "b", {});
    ledger.setItemStatus(fence, a.id, "parked");
    expect(ledger.itemStatusCounts("camp")).toEqual({ queued: 1, running: 0, completed: 0, failed: 0, parked: 1 });
    expect(ledger.campaignIds()).toEqual(["camp"]);
  });
});
