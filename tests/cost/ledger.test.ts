import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CostRecord } from "../../src/contracts.js";
import { CostLedger, CostLedgerError, CostLimitExceededError } from "../../src/cost/ledger.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

function record(overrides: Partial<CostRecord> = {}): CostRecord {
  return {
    callId: "call-1",
    agent: "triager",
    item: "item-1",
    provider: "claude-cli",
    configuredModel: "claude-sonnet-5-5",
    servedModels: ["claude-sonnet-5-5"],
    sessionId: "session-1",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.25,
    costSource: "provider_reported",
    startedAt: "2025-01-01T00:00:00.000Z",
    finishedAt: "2025-01-01T00:00:05.000Z",
    outcome: "ok",
    ...overrides,
  };
}

const unknownCost = (callId: string, item = "item-1"): CostRecord =>
  record({ callId, item, costUsd: null, costSource: "unknown", outcome: "timeout" });

describe("CostLedger", () => {
  let ledger: CostLedger;
  beforeEach(() => {
    ledger = CostLedger.open(":memory:", { limitUsd: 1 });
  });
  afterEach(() => ledger.close());

  it("reserves, settles and reports a known cost", () => {
    ledger.reserve("call-1", 0.5);
    expect(ledger.reservedUsd()).toBeCloseTo(0.5);
    ledger.settle(record());
    expect(ledger.reservedUsd()).toBe(0);
    expect(ledger.spentUsd()).toBeCloseTo(0.25);
    const summary = ledger.summary();
    expect(summary.totalKnownUsd).toBeCloseTo(0.25);
    expect(summary.unknownCount).toBe(0);
    expect(summary.remainingUsd).toBeCloseTo(0.75);
  });

  it("fails a reservation that would pass the limit, counting spent and reserved money", () => {
    ledger.reserve("call-1", 0.6);
    expect(() => ledger.reserve("call-2", 0.5)).toThrow(CostLimitExceededError);
    ledger.settle(record({ costUsd: 0.5 }));
    expect(() => ledger.reserve("call-2", 0.6)).toThrow(CostLimitExceededError);
    ledger.reserve("call-2", 0.5);
    expect(ledger.reservedUsd()).toBeCloseTo(0.5);
  });

  it("keeps the full reservation as spent for a call with unknown cost and reports it separately", () => {
    ledger.reserve("call-u", 0.4);
    ledger.settle(unknownCost("call-u"));
    const summary = ledger.summary();
    expect(summary.spentUsd).toBeCloseTo(0.4);
    expect(summary.totalKnownUsd).toBe(0);
    expect(summary.unknownCount).toBe(1);
    expect(summary.unknownChargedUsd).toBeCloseTo(0.4);
    expect(summary.byAgent["triager"]?.unknownCalls).toBe(1);
    expect(() => ledger.reserve("next", 0.7)).toThrow(CostLimitExceededError);
  });

  it("charges the reported cost when it is above the reservation", () => {
    ledger.reserve("call-1", 0.1);
    ledger.settle(record({ costUsd: 0.3 }));
    expect(ledger.spentUsd()).toBeCloseTo(0.3);
  });

  it("supports opening balances that count as spent", () => {
    ledger.recordOpening("day1", 0.8, "spend before this campaign");
    const summary = ledger.summary();
    expect(summary.openingUsd).toBeCloseTo(0.8);
    expect(summary.spentUsd).toBeCloseTo(0.8);
    expect(summary.totalKnownUsd).toBe(0);
    expect(() => ledger.reserve("call-1", 0.3)).toThrow(CostLimitExceededError);
    expect(() => ledger.recordOpening("day1", 0.1, "duplicate")).toThrow();
  });

  it("summarises per agent and per item", () => {
    ledger.reserve("a", 0.3);
    ledger.reserve("b", 0.3);
    ledger.reserve("c", 0.3);
    ledger.settle(record({ callId: "a", agent: "triager", item: "i1", costUsd: 0.1 }));
    ledger.settle(record({ callId: "b", agent: "auditor", item: "i1", costUsd: 0.2 }));
    ledger.settle({ ...unknownCost("c", "i2"), agent: "auditor" });
    const summary = ledger.summary();
    expect(summary.byAgent["triager"]).toMatchObject({ calls: 1, unknownCalls: 0 });
    expect(summary.byAgent["triager"]?.knownUsd).toBeCloseTo(0.1);
    expect(summary.byAgent["auditor"]).toMatchObject({ calls: 2, unknownCalls: 1 });
    expect(summary.byAgent["auditor"]?.chargedUsd).toBeCloseTo(0.5);
    expect(summary.byItem["i1"]?.knownUsd).toBeCloseTo(0.3);
    expect(summary.byItem["i2"]).toMatchObject({ calls: 1, unknownCalls: 1 });
    expect(summary.totalKnownUsd).toBeCloseTo(0.3);
  });

  it("refuses to settle a call that was not reserved or was settled already", () => {
    expect(() => ledger.settle(record())).toThrow(CostLedgerError);
    ledger.reserve("call-1", 0.5);
    ledger.settle(record());
    expect(() => ledger.settle(record())).toThrow(CostLedgerError);
    expect(() => ledger.reserve("call-1", 0.1)).toThrow(CostLedgerError);
  });

  it("releases an unused reservation", () => {
    ledger.reserve("call-1", 0.9);
    ledger.release("call-1");
    expect(ledger.reservedUsd()).toBe(0);
    expect(() => ledger.release("call-1")).toThrow(CostLedgerError);
    ledger.reserve("call-2", 0.9);
  });

  it("rejects records whose cost and source disagree and bad amounts", () => {
    ledger.reserve("call-1", 0.5);
    expect(() => ledger.settle(record({ costUsd: null }))).toThrow(/unknown/);
    expect(() => ledger.settle(record({ costSource: "unknown" }))).toThrow(/unknown/);
    expect(() => ledger.settle(record({ costUsd: -1 }))).toThrow(CostLedgerError);
    expect(() => ledger.settle(record({ inputTokens: 1.5 }))).toThrow(CostLedgerError);
    expect(() => ledger.reserve("x", 0)).toThrow(CostLedgerError);
    expect(() => ledger.reserve("x", Number.NaN)).toThrow(CostLedgerError);
    // nothing was recorded by the rejected attempts, so the reservation is still open
    expect(ledger.reservedUsd()).toBeCloseTo(0.5);
    ledger.settle(record());
  });
});

describe("CostLedger on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("cost");
  });
  afterEach(() => removeDir(dir));

  it("keeps entries and open reservations across a reopen", () => {
    const path = join(dir, "nested", "cost.sqlite");
    const first = CostLedger.open(path, { limitUsd: 1 });
    first.reserve("done", 0.3);
    first.settle(record({ callId: "done", costUsd: 0.2 }));
    first.reserve("open", 0.3);
    first.close();
    const second = CostLedger.open(path, { limitUsd: 1 });
    expect(second.spentUsd()).toBeCloseTo(0.2);
    expect(second.reservedUsd()).toBeCloseTo(0.3);
    second.close();
  });

  it("cannot update or delete an entry", () => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "cost.sqlite");
    const ledger = CostLedger.open(path, { limitUsd: 1 });
    ledger.reserve("call-1", 0.5);
    ledger.settle(record());
    ledger.close();
    const raw = new DatabaseSync(path);
    expect(() => raw.exec("UPDATE cost_entries SET charged_usd = 0")).toThrow(/append-only/);
    expect(() => raw.exec("DELETE FROM cost_entries")).toThrow(/append-only/);
    raw.close();
    rmSync(path, { force: true });
  });
});
