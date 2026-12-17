import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareRuns, mutatorsObserved } from "../../src/pit/baseline.js";
import { buildBaselineEvidence, type RunInput } from "../../src/pit/evidence.js";
import { parseMutationsXml, type PitMutation } from "../../src/pit/parse.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { MUTATORS, mutationXml, reportXml, type MutationFixture } from "./fixtures.js";

const config = parseTargetConfig(JSON.parse(readFileSync("config/target.json", "utf8")));

const NEGATE_RUN: MutationFixture[] = [
  { status: "KILLED", indexes: ["1"], mutator: MUTATORS.NEGATE },
  { status: "SURVIVED", indexes: ["2"], mutator: MUTATORS.MATH },
  { status: "KILLED", indexes: ["3"], mutator: MUTATORS.NEGATE },
];
const REMOVE_ELSE = "org.pitest.mutationtest.engine.gregor.mutators.experimental.RemoveConditionalMutator_EQUAL_ELSE";
const REMOVE_ORDER = "org.pitest.mutationtest.engine.gregor.mutators.experimental.RemoveConditionalMutator_ORDER_ELSE";
const REMOVE_RUN: MutationFixture[] = [
  { status: "KILLED", indexes: ["1"], mutator: REMOVE_ELSE },
  { status: "SURVIVED", indexes: ["2"], mutator: MUTATORS.MATH },
  { status: "KILLED", indexes: ["3"], mutator: REMOVE_ORDER },
];

function parsed(list: readonly MutationFixture[]): PitMutation[] {
  return [...parseMutationsXml(reportXml(list.map((f) => mutationXml(f)))).mutations];
}

function run(n: number, list: readonly MutationFixture[]): RunInput {
  return {
    run: n,
    durationMs: 1000,
    reportSha256: String(n).padStart(64, "0"),
    report: parseMutationsXml(reportXml(list.map((f) => mutationXml(f)))),
  };
}

function evidenceOf(runs: readonly RunInput[]) {
  return buildBaselineEvidence({
    generatedAt: "2026-12-18T01:02:03.000Z",
    config,
    tools: { java: ["openjdk 21"], maven: ["Apache Maven 3.9.10"], node: "v22", junitPlatformLauncher: null },
    target: { headCommit: config.baseCommit, treeCleanBefore: true, treeCleanAfter: true },
    mavenTest: { durationMs: 1, surefire: { run: 1, failures: 0, errors: 0, skipped: 0 } },
    runs,
  });
}

describe("mutatorsObserved", () => {
  it("lists each mutator class name once, in code-unit order", () => {
    expect(mutatorsObserved(parsed(NEGATE_RUN))).toEqual([MUTATORS.MATH, MUTATORS.NEGATE]);
    expect(mutatorsObserved([])).toEqual([]);
  });
});

describe("mutator sets in the comparison", () => {
  it("are equal and keep the runs stable when both runs used the same mutators", () => {
    const c = compareRuns(parsed(NEGATE_RUN), parsed(NEGATE_RUN));
    expect(c.mutatorSetsEqual).toBe(true);
    expect(c.stable).toBe(true);
  });

  it("make the runs unstable when the mutators differ, even if every key and status matched", () => {
    const a = parsed(NEGATE_RUN);
    const b = a.map((m, i) => (i === 0 ? { ...m, mutator: REMOVE_ELSE } : m));
    const c = compareRuns(a, b);
    expect(c.keySetsEqual).toBe(true);
    expect(c.statusDifferences).toEqual([]);
    expect(c.mutatorSetsEqual).toBe(false);
    expect(c.stable).toBe(false);
  });
});

describe("baseline evidence mutatorsObserved", () => {
  it("records the sorted distinct mutators of every run", () => {
    const e = evidenceOf([run(1, NEGATE_RUN), run(2, NEGATE_RUN)]);
    expect(e.runs.map((r) => r.mutatorsObserved)).toEqual([
      [MUTATORS.MATH, MUTATORS.NEGATE],
      [MUTATORS.MATH, MUTATORS.NEGATE],
    ]);
    expect(e.comparisons[0]).toMatchObject({ mutatorSetsEqual: true, stable: true });
    expect(e.stable).toBe(true);
  });

  it("marks the baseline unstable when one run used other mutators (omitted versus explicit DEFAULTS)", () => {
    const e = evidenceOf([run(1, NEGATE_RUN), run(2, REMOVE_RUN)]);
    expect(e.runs[1]?.mutatorsObserved).toEqual([MUTATORS.MATH, REMOVE_ELSE, REMOVE_ORDER]);
    expect(e.comparisons[0]).toMatchObject({ mutatorSetsEqual: false, stable: false });
    expect(e.stable).toBe(false);
  });
});
