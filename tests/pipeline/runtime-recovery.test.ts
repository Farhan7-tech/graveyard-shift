import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableProvider, reconcileModelCalls } from "../../src/agents/durable-provider.js";
import { ClaudeCliError } from "../../src/agents/claude-cli-provider.js";
import type { CostRecord } from "../../src/contracts.js";
import {
  admissionRefusal,
  decideLimit,
  DEFAULT_FINISH_RESERVE_USD,
  finishReserveFromEnv,
  maxLimitOvershootUsd,
} from "../../src/cost/budget.js";
import { CostLedger, CostLimitExceededError, isBudgetRefusal } from "../../src/cost/ledger.js";
import { containerIdentity, removeCampaignContainers, type DockerCommand } from "../../src/pipeline/container-names.js";
import { CostRecorder } from "../../src/pipeline/costs.js";
import { memoizeBuilds } from "../../src/pipeline/crew.js";
import type { CrewDeps } from "../../src/pipeline/context.js";
import { createTestCommit } from "../../src/pipeline/git.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { candidateStaleReason } from "../../src/pipeline/staleness.js";
import { readCampaignStatus } from "../../src/pipeline/status.js";
import { isTransientFailure, withTransientRetry } from "../../src/pipeline/transient.js";
import { makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";
import { makeHarness, type Harness } from "./harness.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let dir: string;
beforeEach(() => {
  dir = makeTempDir("runtime-recovery");
});
afterEach(() => removeDir(dir));

function cost(callId: string, usd: number | null): CostRecord {
  return {
    callId, agent: "triager", item: "wi_1", provider: "claude-cli", configuredModel: "m", servedModels: ["m"], sessionId: null,
    inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, costUsd: usd,
    costSource: usd === null ? "unknown" : "provider_reported",
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", outcome: usd === null ? "error" : "ok",
  };
}

describe("hard budget", () => {
  it("admits an item only with its worst case and the finishing reserve available", () => {
    expect(admissionRefusal({ remainingUsd: 6, worstCaseItemUsd: 5, finishReserveUsd: 1 })).toBeUndefined();
    expect(admissionRefusal({ remainingUsd: 5.99, worstCaseItemUsd: 5, finishReserveUsd: 1 })).toContain("finishing reserve");
    expect(admissionRefusal({ remainingUsd: -0.01, worstCaseItemUsd: 0, finishReserveUsd: 0 })).toContain("overspent");
  });

  it("reads the finishing reserve from the environment, default 1.00", () => {
    expect(finishReserveFromEnv({})).toBe(DEFAULT_FINISH_RESERVE_USD);
    expect(finishReserveFromEnv({ GRAVEYARD_FINISH_RESERVE_USD: "2.5" })).toBe(2.5);
    expect(() => finishReserveFromEnv({ GRAVEYARD_FINISH_RESERVE_USD: "-1" })).toThrow(/at least 0/);
    expect(() => finishReserveFromEnv({ GRAVEYARD_FINISH_RESERVE_USD: "abc" })).toThrow(/GRAVEYARD_FINISH_RESERVE_USD/);
  });

  it("absorbs an item's overshoot in the reserve before it reaches the limit", () => {
    expect(maxLimitOvershootUsd(0.4, 1)).toBe(0);
    expect(maxLimitOvershootUsd(1.5, 1)).toBeCloseTo(0.5);
  });

  it("records an overshoot, counts it as spent, and refuses a call whose reservation does not fit", () => {
    const ledger = CostLedger.open(":memory:", { limitUsd: 1 });
    ledger.reserve("a", 0.3);
    expect(ledger.settle(cost("a", 0.45))).toBeCloseTo(0.15);
    const summary = ledger.summary();
    expect(summary.overshootCalls).toBe(1);
    expect(summary.overshootUsd).toBeCloseTo(0.15);
    expect(summary.spentUsd).toBeCloseTo(0.45);
    expect(() => ledger.reserve("b", 0.6)).toThrow(CostLimitExceededError);
    ledger.reserve("c", 0.5);
    ledger.settle(cost("c", 0.2));
    expect(ledger.summary().overshootCalls).toBe(1);
    ledger.close();
  });

  it("tells a budget refusal from a failure", () => {
    try {
      const ledger = CostLedger.open(":memory:", { limitUsd: 1 });
      ledger.reserve("x", 2);
    } catch (error) {
      expect(isBudgetRefusal((error as Error).message)).toBe(true);
    }
    expect(isBudgetRefusal("docker is missing")).toBe(false);
  });

  it("pins the limit: the same passes, another is refused, a raise only goes up", () => {
    expect(decideLimit(null, 10, false)).toEqual({ limitUsd: 10, raisedFrom: null });
    expect(decideLimit(10, 10, false)).toEqual({ limitUsd: 10, raisedFrom: null });
    expect(() => decideLimit(10, 20, false)).toThrow(/--raise-limit/);
    expect(decideLimit(10, 20, true)).toEqual({ limitUsd: 20, raisedFrom: 10 });
    expect(() => decideLimit(10, 5, true)).toThrow(/only raises/);
  });

  it("applies the reserve to admission, pins the limit across starts and logs a raise", async () => {
    const h = makeHarness(dir);
    // The worst case of one item is 2.75 USD (Writer round reserve 0.50): 3.5 does not leave a reserve of 1.
    const refused = await h.run({ limit: 1, limitUsd: 3.5, finishReserveUsd: 1 });
    expect(refused.summary.outcomes).toHaveLength(0);
    expect(h.events().filter((e) => e.event === "campaign.stopped")).toHaveLength(1);
    await expect(h.run({ limit: 1, limitUsd: 9, finishReserveUsd: 1 })).rejects.toThrow(/pinned to --limit-usd 3.5/);
    await expect(h.run({ limit: 1, limitUsd: 3, raiseLimit: true })).rejects.toThrow(/only raises/);
    const raised = await h.run({ limit: 1, limitUsd: 9, raiseLimit: true, finishReserveUsd: 1 });
    expect(raised.summary.outcomes[0]?.outcome).toBe("completed");
    expect(h.events().find((e) => e.event === "limit.raised")).toMatchObject({ from_usd: 3.5, to_usd: 9 });
    const status = readCampaignStatus(h.stateDir);
    expect(status.budget?.limitUsd).toBe(9);
  });
});

describe("container names and clean-up", () => {
  it("names a container from campaign, item, step and attempt, and labels it", () => {
    const a = containerIdentity({ campaign: "camp 1", item: "wi_abc", step: "verify-r1-pit", attempt: 2 });
    expect(a).toEqual(containerIdentity({ campaign: "camp 1", item: "wi_abc", step: "verify-r1-pit", attempt: 2 }));
    expect(a.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    expect(a.labels).toEqual({ "gs.campaign": "camp 1", "gs.item": "wi_abc" });
    expect(a.labelArgs).toEqual(["--label", "gs.campaign=camp 1", "--label", "gs.item=wi_abc"]);
    expect(containerIdentity({ campaign: "camp 1", item: "wi_abc", step: "verify-r1-pit", attempt: 3 }).name).not.toBe(a.name);
    expect(containerIdentity({ campaign: "camp 1", item: "wi_other", step: "verify-r1-pit", attempt: 2 }).name).not.toBe(a.name);
  });

  it("lists only this campaign's label and removes what it found", async () => {
    const calls: string[][] = [];
    const id = "a".repeat(64);
    const docker: DockerCommand = async (argv) => {
      calls.push([...argv]);
      return { exitCode: 0, stdout: argv[0] === "ps" ? `${id}\nnot-an-id\n` : "", spawnError: null };
    };
    const result = await removeCampaignContainers("camp1", docker);
    expect(result).toEqual({ removed: [id], skipped: null });
    expect(calls[0]).toEqual(["ps", "-a", "-q", "--no-trunc", "--filter", "label=gs.campaign=camp1"]);
    expect(calls[1]).toEqual(["rm", "-f", id]);
  });

  it("removes nothing when none is found, and reports docker as missing without throwing", async () => {
    const empty: DockerCommand = async () => ({ exitCode: 0, stdout: "", spawnError: null });
    expect(await removeCampaignContainers("c", empty)).toEqual({ removed: [], skipped: null });
    const missing: DockerCommand = async () => ({ exitCode: null, stdout: "", spawnError: { message: "ENOENT" } });
    expect((await removeCampaignContainers("c", missing)).skipped).toContain("ENOENT");
    const broken: DockerCommand = async () => {
      throw new Error("no docker executable");
    };
    expect((await removeCampaignContainers("c", broken)).skipped).toContain("no docker executable");
  });
});

describe("stale work", () => {
  function deps(repo: string, base: string, store: OutcomesStore): CrewDeps {
    return { store, settings: { targetRepo: repo, hooksDir: join(dir, "hooks"), target: { baseCommit: base } } } as unknown as CrewDeps;
  }

  it("recognizes a candidate written against an older class head", async () => {
    const repo = join(dir, "repo");
    const base = makeRepo(repo);
    const store = OutcomesStore.open(join(dir, "o.sqlite"));
    const testPath = "src/test/java/a/ATest.java";
    const where = { campaignId: "camp", className: "a.A", itemId: "wi_2" };
    try {
      expect(await candidateStaleReason(deps(repo, base, store), where, { testPath, previousContent: null })).toBeUndefined();
      const first = await createTestCommit({ repo, hooksDir: join(dir, "hooks"), scratchDir: join(dir, "s"), baseCommit: base, parentCommit: base, testPath, content: "class ATest { void one() {} }\n" });
      store.addAcceptedTest("camp", { itemId: "wi_1", className: "a.A", commit: first.commit, testPath, contentSha256: "x" });
      // Written against the base (no file) while the head now holds wi_1's test: committing would drop it.
      expect(await candidateStaleReason(deps(repo, base, store), where, { testPath, previousContent: null })).toContain("not the file the candidate was written against");
      expect(await candidateStaleReason(deps(repo, base, store), where, { testPath, previousContent: "class ATest { void one() {} }\n" })).toBeUndefined();
      expect(await candidateStaleReason(deps(repo, base, store), where, { testPath, previousContent: "class ATest {}\n" })).toBeDefined();
    } finally {
      store.close();
    }
  });
});

describe("corpus builds", () => {
  it("shares a build and drops one that failed", async () => {
    let calls = 0;
    const get = memoizeBuilds(async (key) => {
      calls += 1;
      if (calls === 1) throw new Error("network");
      return `docs of ${key}`;
    });
    await expect(get("A")).rejects.toThrow("network");
    await Promise.resolve();
    expect(await get("A")).toBe("docs of A");
    expect(await get("A")).toBe("docs of A");
    expect(calls).toBe(2);
  });
});

describe("reservations a dead process left", () => {
  function setup(): { store: OutcomesStore; ledger: CostLedger; costs: CostRecorder; log: string[] } {
    const store = OutcomesStore.open(join(dir, "o.sqlite"));
    const ledger = CostLedger.open(join(dir, "c.sqlite"), { limitUsd: 10 });
    return { store, ledger, costs: new CostRecorder(ledger, store, () => undefined), log: [] };
  }

  it("charges and closes a reservation that has no call id", () => {
    const s = setup();
    s.store.begin("k", { agent: "triager", item: "wi_1", model: "m" });
    s.costs.reserve("c-lost", 1.5, "triager", "wi_1");
    reconcileModelCalls(s.store, s.costs, (event) => s.log.push(event));
    expect(s.log).toContain("model.reservation_reconciled");
    const summary = s.ledger.summary();
    expect(summary.reservedUsd).toBe(0);
    expect(summary.spentUsd).toBeCloseTo(1.5);
    expect(summary.unknownCount).toBe(1);
    s.log.length = 0;
    reconcileModelCalls(s.store, s.costs, (event) => s.log.push(event));
    expect(s.log).not.toContain("model.reservation_reconciled");
    s.store.close();
    s.ledger.close();
  });

  it("stores the call id before reserving, so a crash right after the reservation finds the call", async () => {
    const s = setup();
    const crash = new Error("crash after reserve");
    const provider = createDurableProvider({
      createInner: (hooks) => ({
        id: "m",
        supports: ["text"],
        billing: "free",
        async generate() {
          hooks.reserve("c-1", 1);
          throw crash;
        },
      }),
      store: s.store,
      costs: s.costs,
      log: () => undefined,
      item: "wi_1",
    });
    await expect(
      provider.generate({
        agent: { id: "triager", name: "T", instructions: "x", model: "m", tools: [] },
        messages: [{ role: "user", content: "q", createdAt: new Date().toISOString() }],
        tools: [],
        modalities: ["text"],
      } as never),
    ).rejects.toBe(crash);
    expect(s.store.allCompleted()[0]?.callId).toBe("c-1");
    s.store.close();
    s.ledger.close();
  });
});

describe("transient model failures", () => {
  it("classifies timeouts, network errors, 5xx and rate limits as transient; budget and bad answers not", () => {
    expect(isTransientFailure(new ClaudeCliError("The Claude CLI did not finish", "timeout", "timeout"))).toBe(true);
    expect(isTransientFailure(new ClaudeCliError("API Error: 529 overloaded", "is_error"))).toBe(true);
    expect(isTransientFailure(new ClaudeCliError("exited with code 1: rate limit reached", "exit"))).toBe(true);
    expect(isTransientFailure(new ClaudeCliError("exited with code 1: ECONNRESET", "exit"))).toBe(true);
    expect(isTransientFailure(new ClaudeCliError("Exceeded USD budget (0.25)", "is_error"))).toBe(false);
    expect(isTransientFailure(new ClaudeCliError("not json", "invalid_json"))).toBe(false);
    expect(isTransientFailure(Object.assign(new Error("x"), { status: 503 }))).toBe(true);
    expect(isTransientFailure(Object.assign(new Error("x"), { status: 400 }))).toBe(false);
    expect(isTransientFailure(new Error("plain"))).toBe(false);
  });

  it("repeats a transient failure twice with 30 s and 120 s pauses, then gives up", async () => {
    const pauses: number[] = [];
    let calls = 0;
    const flaky = async (): Promise<string> => {
      calls += 1;
      if (calls < 3) throw new ClaudeCliError("timeout", "timeout", "timeout");
      return "ok";
    };
    const hooks = { sleep: async (ms: number) => void pauses.push(ms), onRetry: () => undefined };
    expect(await withTransientRetry(flaky, hooks)).toBe("ok");
    expect(pauses).toEqual([30_000, 120_000]);
    calls = -5;
    pauses.length = 0;
    await expect(withTransientRetry(flaky, hooks)).rejects.toThrow("timeout");
    expect(pauses).toEqual([30_000, 120_000]);
    let hard = 0;
    await expect(
      withTransientRetry(async () => {
        hard += 1;
        throw new ClaudeCliError("schema", "schema", "invalid_output");
      }, hooks),
    ).rejects.toThrow("schema");
    expect(hard).toBe(1);
  });
});

describe("record transaction", () => {
  it("leaves nothing of a record that fails half way", () => {
    const store = OutcomesStore.open(join(dir, "o.sqlite"));
    store.registerMutations("camp", "cl", [{ key: "k1", className: "a.A", method: "m", line: 1, mutator: "X" } as never]);
    expect(() =>
      store.transaction(() => {
        store.markKilled("camp", "k1", "wi_1", "t", "c");
        throw new Error("crash");
      }),
    ).toThrow("crash");
    expect(store.killedKeys("camp").size).toBe(0);
    store.transaction(() => {
      expect(store.markKilled("camp", "k1", "wi_1", "t", "c")).toBe(true);
    });
    expect(store.killedKeys("camp").has("k1")).toBe(true);
    store.close();
  });
});

describe("a pass with a failing item", () => {
  it("retries it once at the end of the pass, then parks it with its reason", async () => {
    const h: Harness = makeHarness(dir);
    h.cfg.infrastructure = { phase: "suite", on: true };
    const run = await h.run({ limit: 1, retryFailed: true });
    expect(run.summary.outcomes).toHaveLength(1);
    expect(run.summary.outcomes[0]?.outcome).toBe("parked");
    const events = h.events().map((e) => e.event);
    expect(events).toContain("item.retry_scheduled");
    expect(events.filter((e) => e === "item.parked")).toHaveLength(1);
    const again = await h.run({ limit: 1, retryFailed: true });
    expect(again.summary.outcomes[0]?.outcome).toBe("skipped");
  });
});

describe("campaign status", () => {
  it("shows the state of a finished campaign without changing it", async () => {
    const h = makeHarness(dir);
    await h.run({ limit: 1 });
    const status = readCampaignStatus(h.stateDir);
    expect(status.campaign).toBe("camp1");
    expect(status.items.total).toBe(1);
    expect(status.items.done).toBe(1);
    expect(status.items.byDisposition).toEqual({ accepted: 1 });
    expect(status.running).toBe(false);
    expect(status.current).toBeNull();
    expect(status.startedAt).not.toBeNull();
    expect(status.elapsedSeconds).toBeGreaterThanOrEqual(0);
    expect(status.lastEventAt).not.toBeNull();
    expect(status.budget).toMatchObject({ limitUsd: 1000, reservedUsd: 0 });
    expect(status.budget?.spentUsd).toBeGreaterThan(0);
    expect(status.budget?.remainingUsd).toBeCloseTo(1000 - (status.budget?.spentUsd ?? 0));
  });
});
