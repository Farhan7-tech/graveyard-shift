import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Cluster, TestBrief } from "../../src/contracts.js";
import type { CrewDeps } from "../../src/pipeline/context.js";
import { readCompleteResult, readSpentResult, roundInputsKey, type WriterRoundParams } from "../../src/pipeline/writer-step.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

const deps = (baseCommit: string): CrewDeps => ({ settings: { target: { baseCommit } } }) as unknown as CrewDeps;

function params(over: Partial<WriterRoundParams> = {}): WriterRoundParams {
  return {
    round: 1,
    cluster: { id: "c1", className: "a.B" } as unknown as Cluster,
    brief: { decision: "write", behaviorAtRisk: "x" } as unknown as TestBrief,
    previousContent: null,
    feedback: [],
    ...over,
  };
}

describe("roundInputsKey", () => {
  const base = roundInputsKey(deps("a".repeat(40)), params());

  it("is the same for the same inputs, whatever the feedback", () => {
    expect(roundInputsKey(deps("a".repeat(40)), params())).toBe(base);
    expect(roundInputsKey(deps("a".repeat(40)), params({ feedback: ["Round 1: no"] }))).toBe(base);
  });

  it("changes with the class head the round was written for", () => {
    expect(roundInputsKey(deps("a".repeat(40)), params({ previousContent: "class A {}" }))).not.toBe(base);
    const one = roundInputsKey(deps("a".repeat(40)), params({ previousContent: "class A {}" }));
    expect(roundInputsKey(deps("a".repeat(40)), params({ previousContent: "class A { }" }))).not.toBe(one);
    expect(roundInputsKey(deps("a".repeat(40)), params({ previousContent: "" }))).not.toBe(base);
  });

  it("changes with the brief, the round, the cluster and the base commit", () => {
    const other = { decision: "write", behaviorAtRisk: "y" } as unknown as TestBrief;
    expect(roundInputsKey(deps("a".repeat(40)), params({ brief: other }))).not.toBe(base);
    expect(roundInputsKey(deps("a".repeat(40)), params({ round: 2 }))).not.toBe(base);
    expect(roundInputsKey(deps("a".repeat(40)), params({ cluster: { id: "c2", className: "a.B" } as unknown as Cluster }))).not.toBe(base);
    expect(roundInputsKey(deps("b".repeat(40)), params())).not.toBe(base);
  });
});

describe("reading a Tirion result file", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("writer-result");
  });
  afterEach(() => removeDir(dir));

  function write(name: string, status: string, micros: number | null): string {
    const path = join(dir, name);
    const session = micros === null ? {} : { estimated_usd_micros: micros };
    writeFileSync(path, JSON.stringify({ session_id: "s1", outcome: { status }, usage: { session } }));
    return path;
  }

  it("counts only a completed result as finished work", () => {
    expect(readCompleteResult(write("a.json", "completed", 5))?.sessionId).toBe("s1");
    expect(readCompleteResult(write("b.json", "timed_out", 5))).toBeNull();
  });

  it("finds the cost of a round that did not complete, so its reservation is settled with it", () => {
    expect(readSpentResult(write("c.json", "timed_out", 250_000))?.costMicros).toBe(250_000);
    expect(readSpentResult(write("d.json", "failed", 0))?.costMicros).toBe(0);
  });

  it("finds nothing when the file has no cost, no session or does not exist", () => {
    expect(readSpentResult(write("e.json", "completed", null))).toBeNull();
    writeFileSync(join(dir, "f.json"), "{\"outcome\":{}}");
    expect(readSpentResult(join(dir, "f.json"))).toBeNull();
    expect(readSpentResult(join(dir, "missing.json"))).toBeNull();
  });
});
