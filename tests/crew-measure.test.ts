import { describe, expect, it } from "vitest";
import {
  assertNoAbsolutePaths,
  interruptedWriterRound,
  measure,
  measureCosts,
  repeatedAfterCompletion,
  splitRuns,
  type Check,
  type MeasureInput,
} from "../scripts/lib/crew-measure.js";
import type { LogRecord } from "../src/log/jsonl.js";
import { COSTS, ITEM, passingInput, passingLog, rec } from "./helpers/crew-drill-fixture.js";

function failed(input: MeasureInput): string[] {
  return measure(input).checks.filter((c: Check) => !c.pass).map((c) => c.name);
}

function withRecords(input: MeasureInput, extra: readonly LogRecord[]): MeasureInput {
  return { ...input, records: [...input.records, ...extra] };
}

describe("crew drill measurement", () => {
  it("passes on the recorded log of a clean recovery", () => {
    const result = measure(passingInput());
    expect(result.checks.filter((c) => !c.pass)).toEqual([]);
    expect(result.disposition).toBe("accepted");
    expect(result.model.reused.map((r) => r.agent)).toEqual(["triager"]);
    expect(result.timeline).toHaveLength(4);
    expect(result.timeline[2]?.first_recovery_event?.event).toBe("model.reused");
    expect(result.timeline[3]?.first_new_work?.event).toBe("step.executed");
    expect(result.timeline[0]?.first_new_work).toBeNull();
  });

  it("detects a paid call repeated for the same request key", () => {
    const again = [
      rec("d", "model.started", { agent: "auditor", key: "k2auditor000" }, ITEM),
      rec("d", "model.completed", { agent: "auditor", key: "k2auditor000", call_id: "call-a2" }, ITEM),
    ];
    const input = withRecords(passingInput(), again);
    const rows = [...input.modelCalls, { requestKey: "k2".repeat(32), callId: "call-a2", agent: "auditor", status: "completed" }];
    const names = failed({ ...input, modelCalls: rows });
    expect(names).toContain("every model request key has at most one completed paid call");
    expect(names).toContain("no model.started after a completed call with the same key");
  });

  it("detects a model.started after a completed call even when only the log shows it", () => {
    const names = failed(withRecords(passingInput(), [rec("d", "model.started", { agent: "triager", key: "k1triager000" }, ITEM)]));
    expect(names).toEqual(["no model.started after a completed call with the same key"]);
  });

  it("detects a Tirion writer round that ran twice", () => {
    const again = [
      rec("d", "writer.started", { round: 1, call_id: "writer:wi_item0001:r1:a2" }, ITEM),
      rec("d", "writer.completed", { round: 1, outcome: "ok", session: "sess-2" }, ITEM),
    ];
    const input = withRecords(passingInput(), again);
    const costs = [...COSTS, { callId: "writer:wi_item0001:r1:a2", agent: "writer", chargedUsd: 0.12, costSource: "local_estimate" }];
    const names = failed({ ...input, costsFinal: costs });
    expect(names).toContain("exactly one Tirion writer session per round");
    expect(names).toContain("the finished writer session was adopted after the kill, not repeated");
  });

  it("detects an unfinished writer round that was repaid as an unknown cost", () => {
    const input = withRecords(passingInput(), [rec("c", "writer.outcome_unknown", { round: 1, call_id: "writer:wi_item0001:r1:a1" }, ITEM)]);
    expect(failed(input)).toContain("exactly one Tirion writer session per round");
  });

  it("detects a second certificate directory and certificate id", () => {
    const input = withRecords(passingInput(), [rec("d", "certificate.created", { id: "cert-2", commit: "c0mm1t" }, ITEM)]);
    const names = failed({ ...input, certificates: { dirs: [ITEM, "wi_other"], ids: ["cert-1", "cert-2"] } });
    expect(names).toContain("exactly one certificate directory and one certificate id");
  });

  it("detects a second branch ref or commit", () => {
    const input = passingInput();
    const names = failed({
      ...input,
      git: { ...input.git, refs: [...input.git.refs, { name: "refs/heads/graveyard/camp/other", commit: "0th3r" }], commitsAhead: { ...input.git.commitsAhead, "refs/heads/graveyard/camp/other": 1 } },
    });
    expect(names).toContain("exactly one branch ref and one commit for the item");
  });

  it("detects a dirty working tree of the target clone", () => {
    const input = passingInput();
    expect(failed({ ...input, git: { ...input.git, treeClean: false, treeStatus: "?? stray.txt" } })).toEqual([
      "the target clone's working tree is clean and its HEAD did not move",
    ]);
  });

  it("detects a baseline phase that ran twice or a changed report", () => {
    const twice = withRecords(passingInput(), [rec("d", "step.executed", { step: "baseline", attempt: 2 }, "wi_baseline")]);
    expect(failed({ ...twice, baseline: { ...twice.baseline, attempts: 2 } })).toContain("the baseline container phase ran exactly once");
    const changed = passingInput();
    expect(failed({ ...changed, baseline: { ...changed.baseline, hashFinal: "b".repeat(64) } })).toContain("the stored baseline report hash is unchanged");
  });

  it("detects a completed verifier phase that ran again after the last restart", () => {
    const names = failed(withRecords(passingInput(), [rec("d", "step.executed", { step: "verify-r1-pit", attempt: 2 }, ITEM)]));
    expect(names).toContain("completed verifier phases were not run again");
    expect(names).toContain("no completed step of any kind was executed again");
  });

  it("detects a cost total that differs from the unique calls, and a final total that adds a completed call", () => {
    const input = passingInput();
    const higher = [...COSTS.slice(0, 2), { callId: "call-a1", agent: "auditor", chargedUsd: 0.5, costSource: "provider_reported" }];
    expect(failed({ ...input, costsBeforeLastRestart: higher, costsFinal: higher })).toContain("the total charged before the last restart equals the sum of the unique calls");
    const paidAgain = withRecords(input, [rec("d", "cost.recorded", { call_id: "call-a1", agent: "auditor", charged_usd: 0.2, cost_source: "provider_reported" }, ITEM)]);
    expect(failed(paidAgain)).toContain("the final total adds only calls that had not completed");
  });

  it("accepts a final total that adds only calls recorded after the last restart", () => {
    const input = passingInput();
    const extra = { callId: "call-late", agent: "auditor", chargedUsd: 0.3, costSource: "provider_reported" };
    const withLate = withRecords(input, [rec("d", "cost.recorded", { call_id: "call-late", agent: "auditor", charged_usd: 0.3, cost_source: "provider_reported" }, ITEM)]);
    expect(failed({ ...withLate, costsFinal: [...COSTS, extra] })).toEqual([]);
    const costs = measureCosts(splitRuns(withLate.records), COSTS, [...COSTS, extra]);
    expect(costs.addedAfterRestartUsd).toBeCloseTo(0.3, 9);
    expect(costs.newCallIds).toEqual(["call-late"]);
  });

  it("does not expect a certificate when the item ended rejected, and reports that disposition", () => {
    const input = passingInput();
    const records = passingLog().filter((r) => !["effect.created", "certificate.created"].includes(r.event));
    const rejected = {
      ...input,
      records,
      dispositions: [{ itemId: ITEM, disposition: "rejected", commit: null }],
      certificates: { dirs: [], ids: [] },
      git: { ...input.git, refs: [], commitsAhead: {} },
    };
    const result = measure(rejected);
    expect(result.disposition).toBe("rejected");
    expect(result.checks.filter((c) => !c.pass)).toEqual([]);
    expect(result.checks.map((c) => c.name)).toContain("no certificate, ref or commit for an item that was not accepted");
    const stray = measure({ ...rejected, certificates: { dirs: [ITEM], ids: ["cert-1"] } });
    expect(stray.checks.filter((c) => !c.pass).map((c) => c.name)).toEqual(["no certificate, ref or commit for an item that was not accepted"]);
  });

  it("reports an item that was lost, duplicated or left in infrastructure error", () => {
    const input = passingInput();
    expect(failed({ ...input, workItems: [input.workItems[0] ?? { id: "", key: "baseline", status: "completed" }] })).toContain("no item was lost or duplicated");
    expect(failed({ ...input, dispositions: [{ itemId: ITEM, disposition: "infrastructure_error", commit: null }] })).toContain("the final disposition was reached");
  });

  it("detects an orphan container and a coordinator that was not killed", () => {
    const input = passingInput();
    expect(failed({ ...input, containers: ["gs-verify-pit-abc"] })).toEqual(["no container of ours is left running"]);
    const alive = input.starts.map((s) => (s.index === 2 ? { ...s, confirmedDead: false } : s));
    expect(failed({ ...input, starts: alive })).toContain("every later hold killed its coordinator, or the item had ended before reaching it");
  });
});

describe("crew drill helpers", () => {
  it("splits the log by run id in order of first appearance", () => {
    expect(splitRuns(passingLog()).map((run) => run[0]?.run_id)).toEqual(["a", "b", "c", "d"]);
  });

  it("finds the writer round a hold interrupted", () => {
    const run = splitRuns(passingLog())[1] ?? [];
    expect(interruptedWriterRound(run)).toBe(1);
    expect(interruptedWriterRound(splitRuns(passingLog())[0] ?? [])).toBeNull();
  });

  it("lists steps executed after they completed", () => {
    const log = [
      rec("x", "step.executed", { step: "s", attempt: 1 }, "i"),
      rec("x", "step.completed", { step: "s", attempt: 1 }, "i"),
      rec("y", "step.executed", { step: "s", attempt: 2 }, "i"),
      rec("y", "step.executed", { step: "s", attempt: 1 }, "other"),
    ];
    expect(repeatedAfterCompletion(log)).toEqual(["s"]);
  });

  it("refuses evidence that holds a local absolute path", () => {
    expect(() => assertNoAbsolutePaths('{"a":"C:\\\\Users\\\\x"}')).toThrow(/absolute path/);
    expect(() => assertNoAbsolutePaths('{"a":"/home/runner/x"}')).toThrow(/absolute path/);
    expect(() => assertNoAbsolutePaths('{"a":"state/certificates"}')).not.toThrow();
  });
});
