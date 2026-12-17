import { describe, expect, it } from "vitest";
import {
  buildWorkItems,
  compareRuns,
  countByStatus,
  familyRank,
  mutatorFamily,
  selectCandidates,
  statusDigest,
} from "../../src/pit/baseline.js";
import { parseMutationsXml, type PitMutation } from "../../src/pit/parse.js";
import { ALL_STATUSES, MUTATORS, mutationXml, reportXml, type MutationFixture } from "./fixtures.js";

function mutations(fixtures: readonly MutationFixture[]): PitMutation[] {
  return [...parseMutationsXml(reportXml(fixtures.map((f) => mutationXml(f)))).mutations];
}

const base: MutationFixture[] = [
  { status: "KILLED", indexes: ["1"], killingTests: "t1|t2" },
  { status: "SURVIVED", indexes: ["2"], killingTests: "" },
  { status: "NO_COVERAGE", indexes: ["3"], killingTests: "" },
];

describe("countByStatus", () => {
  it("counts every status, zero-filled", () => {
    const counts = countByStatus(mutations(base));
    expect(Object.keys(counts).sort()).toEqual([...ALL_STATUSES].sort());
    expect(counts.KILLED).toBe(1);
    expect(counts.SURVIVED).toBe(1);
    expect(counts.NO_COVERAGE).toBe(1);
    expect(counts.TIMED_OUT).toBe(0);
  });
});

describe("compareRuns", () => {
  it("calls identical runs stable with equal digests", () => {
    const c = compareRuns(mutations(base), mutations(base));
    expect(c).toMatchObject({
      keySetsEqual: true,
      stable: true,
      missingKeys: [],
      extraKeys: [],
      statusDifferences: [],
      killingTestDifferences: [],
    });
    expect(c.digestA).toBe(c.digestB);
  });

  it("ignores the order of mutations", () => {
    const c = compareRuns(mutations(base), mutations([...base].reverse()));
    expect(c.stable).toBe(true);
    expect(c.digestA).toBe(c.digestB);
  });

  it("reports missing and extra keys separately, and is not stable", () => {
    const a = mutations(base);
    const b = mutations([base[0] as MutationFixture, { status: "SURVIVED", indexes: ["99"] }]);
    const c = compareRuns(a, b);
    expect(c.keySetsEqual).toBe(false);
    expect(c.stable).toBe(false);
    expect(c.missingKeys).toEqual([a[1]?.key, a[2]?.key].sort());
    expect(c.extraKeys).toEqual([b[1]?.key]);
    expect(c.statusDifferences).toEqual([]);
    expect(c.digestA).not.toBe(c.digestB);
  });

  it("reports status drift and is not stable", () => {
    const drifted = base.map((f, i) => (i === 1 ? { ...f, status: "KILLED", killingTests: "t9" } : f));
    const a = mutations(base);
    const c = compareRuns(a, mutations(drifted));
    expect(c.keySetsEqual).toBe(true);
    expect(c.stable).toBe(false);
    expect(c.statusDifferences).toEqual([{ key: a[1]?.key, a: "SURVIVED", b: "KILLED" }]);
    expect(c.digestA).not.toBe(c.digestB);
  });

  it("reports killing-test drift on its own and stays stable", () => {
    const drifted = base.map((f, i) => (i === 0 ? { ...f, killingTests: "t2|t3" } : f));
    const a = mutations(base);
    const c = compareRuns(a, mutations(drifted));
    expect(c.stable).toBe(true);
    expect(c.statusDifferences).toEqual([]);
    expect(c.digestA).toBe(c.digestB);
    expect(c.killingTestDifferences).toEqual([{ key: a[0]?.key, onlyInA: ["t1"], onlyInB: ["t3"] }]);
  });

  it("treats reordered killing tests as the same set", () => {
    const reordered = base.map((f, i) => (i === 0 ? { ...f, killingTests: "t2|t1" } : f));
    expect(compareRuns(mutations(base), mutations(reordered)).killingTestDifferences).toEqual([]);
  });

  it("returns per-run counts", () => {
    const c = compareRuns(mutations(base), mutations(base.slice(0, 1)));
    expect(c.countsA.SURVIVED).toBe(1);
    expect(c.countsB.SURVIVED).toBe(0);
  });

  it("throws on duplicate keys within a run", () => {
    const a = mutations(base);
    expect(() => compareRuns([...a, ...a], a)).toThrow(/duplicate mutation key/);
  });
});

describe("statusDigest", () => {
  it("depends on key and status only", () => {
    const withTests = base.map((f) => ({ ...f, killingTests: "zzz", lineNumber: "1" }));
    expect(statusDigest(mutations(withTests))).toBe(statusDigest(mutations(base)));
    expect(statusDigest(mutations(base))).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("selectCandidates", () => {
  it("keeps SURVIVED and NO_COVERAGE apart and drops every other status", () => {
    const all = mutations(ALL_STATUSES.flatMap((status, i) => [{ status, indexes: [String(i)] }]));
    const c = selectCandidates(all);
    expect(c.survived.map((m) => m.status)).toEqual(["SURVIVED"]);
    expect(c.noCoverage.map((m) => m.status)).toEqual(["NO_COVERAGE"]);
  });
});

describe("mutatorFamily and familyRank", () => {
  it("strips package and variant suffix", () => {
    expect(mutatorFamily(MUTATORS.BOUNDARY)).toBe("ConditionalsBoundaryMutator");
    expect(mutatorFamily("org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_EQUAL_IF")).toBe(
      "RemoveConditionalMutator",
    );
    expect(mutatorFamily("Plain")).toBe("Plain");
  });

  it("ranks boundary, then conditional, then the rest", () => {
    expect(familyRank("ConditionalsBoundaryMutator")).toBe(0);
    expect(familyRank("NegateConditionalsMutator")).toBe(1);
    expect(familyRank("RemoveConditionalMutator")).toBe(1);
    expect(familyRank("MathMutator")).toBe(2);
  });
});

describe("buildWorkItems", () => {
  const survived = (n: number, extra: MutationFixture = {}): MutationFixture[] =>
    Array.from({ length: n }, (_, i) => ({
      status: "SURVIVED",
      indexes: [String(100 + i)],
      lineNumber: String(10 + i),
      mutator: MUTATORS.MATH,
      ...extra,
    }));

  it("never exceeds six mutations per item and keeps every mutation once", () => {
    const all = mutations(survived(14));
    const items = buildWorkItems(selectCandidates(all));
    expect(items.map((i) => i.mutations.length)).toEqual([6, 6, 2]);
    const keys = items.flatMap((i) => i.mutations.map((m) => m.key));
    expect(new Set(keys).size).toBe(14);
    expect(keys.sort()).toEqual(all.map((m) => m.key).sort());
  });

  it("honours a custom limit and rejects a bad one", () => {
    const items = buildWorkItems(selectCandidates(mutations(survived(5))), 2);
    expect(items.map((i) => i.mutations.length)).toEqual([2, 2, 1]);
    expect(() => buildWorkItems(selectCandidates([]), 0)).toThrow(RangeError);
  });

  it("groups by class, method and descriptor", () => {
    const all = mutations([
      ...survived(2),
      ...survived(2, { mutatedMethod: "other" }),
      ...survived(2, { methodDescription: "(I)Z" }),
      ...survived(2, { mutatedClass: "a.Z" }),
    ]);
    const items = buildWorkItems(selectCandidates(all));
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(new Set(item.mutations.map((m) => [m.mutatedClass, m.mutatedMethod, m.methodDescription].join("#"))).size).toBe(1);
    }
  });

  it("puts boundary first, then conditional, then others, within and across groups", () => {
    const all = mutations([
      { status: "SURVIVED", indexes: ["1"], mutator: MUTATORS.MATH, lineNumber: "1" },
      { status: "SURVIVED", indexes: ["2"], mutator: MUTATORS.NEGATE, lineNumber: "2" },
      { status: "SURVIVED", indexes: ["3"], mutator: MUTATORS.BOUNDARY, lineNumber: "3" },
      { status: "SURVIVED", indexes: ["4"], mutator: MUTATORS.VOID_CALL, mutatedMethod: "zzz", lineNumber: "4" },
      { status: "SURVIVED", indexes: ["5"], mutator: MUTATORS.BOUNDARY, mutatedClass: "a.Z", lineNumber: "5" },
    ]);
    const items = buildWorkItems(selectCandidates(all));
    expect(items.map((i) => i.rank)).toEqual([0, 0, 2]);
    expect(items[1]?.mutations.map((m) => mutatorFamily(m.mutator))).toEqual([
      "ConditionalsBoundaryMutator",
      "NegateConditionalsMutator",
      "MathMutator",
    ]);
    expect(items.map((i) => i.mutatedClass)).toEqual([
      "a.Z",
      "org.apache.commons.validator.routines.ISBNValidator",
      "org.apache.commons.validator.routines.ISBNValidator",
    ]);
  });

  it("orders the mutations inside a group by family, then line, then indexes", () => {
    const all = mutations([
      { status: "SURVIVED", indexes: ["9"], mutator: MUTATORS.MATH, lineNumber: "20" },
      { status: "SURVIVED", indexes: ["8"], mutator: MUTATORS.MATH, lineNumber: "10" },
      { status: "SURVIVED", indexes: ["7"], mutator: MUTATORS.MATH, lineNumber: "10" },
      { status: "SURVIVED", indexes: ["6"], mutator: MUTATORS.BOOLEAN_TRUE, lineNumber: "99" },
    ]);
    const [item] = buildWorkItems(selectCandidates(all));
    expect(item?.mutations.map((m) => m.indexes[0])).toEqual([6, 7, 8, 9]);
  });

  it("is deterministic whatever the input order", () => {
    const fixtures: MutationFixture[] = [
      ...survived(8),
      ...survived(7, { mutatedMethod: "b", mutator: MUTATORS.BOUNDARY }),
      { status: "NO_COVERAGE", indexes: ["500"], mutator: MUTATORS.NEGATE },
      { status: "NO_COVERAGE", indexes: ["501"], mutator: MUTATORS.MATH, mutatedClass: "a.Z" },
    ];
    const forward = buildWorkItems(selectCandidates(mutations(fixtures)));
    const backward = buildWorkItems(selectCandidates(mutations([...fixtures].reverse())));
    expect(backward.map((i) => [i.id, i.mutations.map((m) => m.key)])).toEqual(
      forward.map((i) => [i.id, i.mutations.map((m) => m.key)]),
    );
    expect(new Set(forward.map((i) => i.id)).size).toBe(forward.length);
  });

  it("keeps the chunks of one group in order", () => {
    const items = buildWorkItems(selectCandidates(mutations(survived(13))));
    const lines = items.flatMap((i) => i.mutations.map((m) => m.lineNumber));
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
  });

  it("never mixes SURVIVED and NO_COVERAGE in one item", () => {
    const all = mutations([
      { status: "SURVIVED", indexes: ["1"] },
      { status: "NO_COVERAGE", indexes: ["2"] },
    ]);
    const items = buildWorkItems(selectCandidates(all));
    expect(items.map((i) => i.status)).toEqual(["SURVIVED", "NO_COVERAGE"]);
    expect(items.every((i) => i.mutations.length === 1)).toBe(true);
  });

  it("rejects a mutation listed under the wrong status", () => {
    const [killed] = mutations([{ status: "KILLED" }]);
    expect(() => buildWorkItems({ survived: [killed as PitMutation], noCoverage: [] })).toThrow(/listed as SURVIVED/);
  });

  it("returns nothing for no candidates", () => {
    expect(buildWorkItems({ survived: [], noCoverage: [] })).toEqual([]);
  });
});
