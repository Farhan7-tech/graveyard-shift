import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BASELINE_SCHEMA,
  baselineAccepted,
  buildBaselineEvidence,
  findForbiddenStrings,
  type BaselineEvidenceInput,
  type RunInput,
} from "../../src/pit/evidence.js";
import { parseMutationsXml } from "../../src/pit/parse.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { MUTATORS, mutationXml, reportXml, type MutationFixture } from "./fixtures.js";

const config = parseTargetConfig(JSON.parse(readFileSync("config/target.json", "utf8")));

const fixtures: MutationFixture[] = [
  { status: "KILLED", indexes: ["1"], killingTests: "t1|t2" },
  { status: "SURVIVED", indexes: ["2"], killingTests: "", mutator: MUTATORS.NEGATE, description: "negated" },
  { status: "NO_COVERAGE", indexes: ["3"], killingTests: "", mutatedClass: "a.Z" },
  { status: "TIMED_OUT", indexes: ["4"], killingTests: "" },
];

function run(n: number, list: readonly MutationFixture[], durationMs = 1000): RunInput {
  return {
    run: n,
    durationMs,
    reportSha256: String(n).padStart(64, "0"),
    report: parseMutationsXml(reportXml(list.map((f) => mutationXml(f)))),
  };
}

function input(runs: readonly RunInput[], overrides: Partial<BaselineEvidenceInput> = {}): BaselineEvidenceInput {
  return {
    generatedAt: "2026-12-18T01:02:03.000Z",
    config,
    tools: { java: ["openjdk 21"], maven: ["Apache Maven 3.9.10"], node: "v22", junitPlatformLauncher: "1.14.4" },
    target: { headCommit: config.baseCommit, treeCleanBefore: true, treeCleanAfter: true },
    mavenTest: { durationMs: 33000, surefire: { run: 3299, failures: 0, errors: 0, skipped: 3 } },
    runs,
    ...overrides,
  };
}

describe("buildBaselineEvidence", () => {
  it("derives counts, digests and candidates from the runs", () => {
    const e = buildBaselineEvidence(input([run(1, fixtures, 99000), run(2, fixtures, 112000)]));
    expect(e.schema).toBe(BASELINE_SCHEMA);
    expect(e.stable).toBe(true);
    expect(e.runs.map((r) => [r.run, r.durationMs, r.mutationCount])).toEqual([
      [1, 99000, 4],
      [2, 112000, 4],
    ]);
    expect(e.runs[0]?.counts).toMatchObject({ KILLED: 1, SURVIVED: 1, NO_COVERAGE: 1, TIMED_OUT: 1 });
    expect(e.runs[0]?.digest).toBe(e.runs[1]?.digest);
    expect(e.runs[0]?.reportSha256).toBe("0".repeat(63) + "1");
    expect(e.comparisons).toHaveLength(1);
    expect(e.comparisons[0]).toMatchObject({ stable: true, digestsEqual: true, statusDifferences: [] });
    expect(e.perClass["a.Z"]?.NO_COVERAGE).toBe(1);
    expect(Object.keys(e.perClass)).toEqual(["a.Z", "org.apache.commons.validator.routines.ISBNValidator"]);
    expect(e.candidates).toMatchObject({ survivedCount: 1, noCoverageCount: 1, workItemCount: 2 });
    const survivedGroup = e.candidates.groups.find((g) => g.status === "SURVIVED");
    expect(survivedGroup).toMatchObject({
      class: "org.apache.commons.validator.routines.ISBNValidator",
      method: "validate",
      descriptor: "(Ljava/lang/String;)Z",
    });
    expect(survivedGroup?.mutations[0]).toMatchObject({
      line: 42,
      mutator: MUTATORS.NEGATE,
      status: "SURVIVED",
      description: "negated",
      family: "NegateConditionalsMutator",
    });
    expect(e.candidates.groups.flatMap((g) => g.mutations.map((m) => m.status))).not.toContain("TIMED_OUT");
    expect(e.tools).toMatchObject({ pit: "1.31.0", junitPlatformLauncher: "1.14.4" });
    expect(e.mavenTest.surefire.run).toBe(3299);
    expect(baselineAccepted(e)).toBe(true);
  });

  it("marks status drift as unstable and not accepted", () => {
    const drifted = fixtures.map((f, i) => (i === 1 ? { ...f, status: "KILLED" } : f));
    const e = buildBaselineEvidence(input([run(1, fixtures), run(2, drifted)]));
    expect(e.stable).toBe(false);
    expect(e.comparisons[0]?.statusDifferences).toHaveLength(1);
    expect(baselineAccepted(e)).toBe(false);
  });

  it("compares every later run with the first", () => {
    const e = buildBaselineEvidence(input([run(1, fixtures), run(2, fixtures), run(3, fixtures.slice(0, 2))]));
    expect(e.comparisons.map((c) => [c.baselineRun, c.otherRun, c.stable])).toEqual([
      [1, 2, true],
      [1, 3, false],
    ]);
    expect(e.stable).toBe(false);
  });

  it("is not accepted when the target tree changed", () => {
    const e = buildBaselineEvidence(
      input([run(1, fixtures), run(2, fixtures)], {
        target: { headCommit: config.baseCommit, treeCleanBefore: true, treeCleanAfter: false },
      }),
    );
    expect(e.stable).toBe(true);
    expect(baselineAccepted(e)).toBe(false);
  });

  it("needs at least two runs", () => {
    expect(() => buildBaselineEvidence(input([run(1, fixtures)]))).toThrow(/at least two runs/);
    expect(() => buildBaselineEvidence(input([]))).toThrow(/at least two runs/);
  });

  it("holds no absolute local path", () => {
    const text = JSON.stringify(buildBaselineEvidence(input([run(1, fixtures), run(2, fixtures)])));
    expect(text).not.toMatch(/(?<![A-Za-z])[A-Za-z]:[\\/]|\/Users\/|\/home\//);
  });
});

describe("findForbiddenStrings", () => {
  it("finds a path in any slash style and ignores tiny values", () => {
    const text = JSON.stringify({ p: "C:\\work\\gs", q: "C:/work/gs/x" });
    expect(findForbiddenStrings(text, ["C:\\work\\gs"])).toHaveLength(2);
    expect(findForbiddenStrings(text, ["/", "ab"])).toEqual([]);
    expect(findForbiddenStrings("clean", ["C:\\work\\gs"])).toEqual([]);
  });
});
