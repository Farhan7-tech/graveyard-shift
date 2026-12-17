import { describe, expect, it } from "vitest";
import {
  overallDisposition,
  parseAuditVerdict,
  parseCluster,
  parseTestBrief,
  type Cluster,
  type Disposition,
} from "../src/contracts.js";

const SHA = "a".repeat(64);

function mutation(n: number): Record<string, unknown> {
  return {
    key: `k${n}`,
    displayId: `M${n}`,
    className: "org.example.Isbn",
    method: "isValid",
    descriptor: "(Ljava/lang/String;)Z",
    indexes: [n, n + 1],
    mutator: "CONDITIONALS_BOUNDARY",
    line: 40 + n,
    description: "changed conditional boundary",
    baselineStatus: n % 2 === 0 ? "SURVIVED" : "NO_COVERAGE",
  };
}

function clusterInput(count = 2): Record<string, unknown> {
  return {
    id: "c1",
    className: "org.example.Isbn",
    method: "isValid",
    descriptor: "(Ljava/lang/String;)Z",
    mutations: Array.from({ length: count }, (_, i) => mutation(i + 1)),
  };
}

function cluster(count = 2): Cluster {
  const r = parseCluster(clusterInput(count));
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

function briefInput(): Record<string, unknown> {
  return {
    clusterId: "c1",
    decision: "write",
    deferReason: null,
    behaviorAtRisk: "Check digit boundary",
    contract: [{ sourceId: "s1", quote: "The check digit is mod 11", location: "Isbn.java:12" }],
    mutationAssessments: [
      { key: "k1", assessment: "distinguishable", reason: "boundary" },
      { key: "k2", assessment: "likely_equivalent", reason: "dead branch" },
    ],
    suggestedCases: [{ input: "0306406152", expected: "true", rationale: "valid ISBN-10" }],
  };
}

function quote(): Record<string, unknown> {
  return {
    sourceId: "s1",
    quote: "The check digit is mod 11",
    location: "Isbn.java:12",
    verified: true,
    sourceKind: "javadoc",
  };
}

function assertion(id: string, disposition: Disposition): Record<string, unknown> {
  return {
    assertionId: id,
    line: 10,
    code: "assertTrue(v.isValid(\"0306406152\"))",
    expected: "true",
    quotes: [quote()],
    explanation: "Javadoc states the rule",
    disposition,
  };
}

function auditInput(): Record<string, unknown> {
  return {
    candidateSha256: SHA,
    model: "other-model",
    assertions: [assertion("a1", "SUPPORTED"), assertion("a2", "SUPPORTED")],
    overall: "SUPPORTED",
    failClosedReason: null,
    label: "llm-judgement",
  };
}

function errorOf(r: { ok: boolean; error?: string }): string {
  expect(r.ok).toBe(false);
  return r.error ?? "";
}

describe("overallDisposition", () => {
  const d = (...xs: Disposition[]) => overallDisposition(xs.map((disposition) => ({ disposition })));

  it("is UNCERTAIN for an empty list", () => {
    expect(d()).toBe("UNCERTAIN");
  });
  it("is SUPPORTED only when every assertion is supported", () => {
    expect(d("SUPPORTED", "SUPPORTED")).toBe("SUPPORTED");
  });
  it("lets CONTRADICTS win over everything", () => {
    expect(d("SUPPORTED", "UNCERTAIN", "UNSUPPORTED", "CONTRADICTS")).toBe("CONTRADICTS");
  });
  it("lets UNSUPPORTED win over UNCERTAIN and SUPPORTED", () => {
    expect(d("SUPPORTED", "UNCERTAIN", "UNSUPPORTED")).toBe("UNSUPPORTED");
  });
  it("is UNCERTAIN when any assertion is uncertain and none is worse", () => {
    expect(d("SUPPORTED", "UNCERTAIN")).toBe("UNCERTAIN");
  });
});

describe("parseCluster", () => {
  it("accepts 1 to 6 mutations and returns the parsed value", () => {
    for (const n of [1, 6]) expect(parseCluster(clusterInput(n)).ok).toBe(true);
    expect(cluster(2).mutations[0]?.key).toBe("k1");
  });

  it("rejects 0 and 7 mutations", () => {
    expect(errorOf(parseCluster(clusterInput(0)))).toContain("1 to 6");
    expect(errorOf(parseCluster(clusterInput(7)))).toContain("1 to 6");
  });

  it("rejects non-objects", () => {
    for (const bad of [null, undefined, 1, "x", [], [clusterInput()]]) expect(parseCluster(bad).ok).toBe(false);
  });

  it("rejects extra and missing fields at both levels", () => {
    expect(errorOf(parseCluster({ ...clusterInput(), extra: 1 }))).toContain("unexpected field(s) extra");
    const { id: _id, ...noId } = clusterInput();
    expect(errorOf(parseCluster(noId))).toContain("missing field(s) id");
    const c = clusterInput();
    c["mutations"] = [{ ...mutation(1), extra: true }];
    expect(errorOf(parseCluster(c))).toContain("mutations[0]");
    const { mutator: _m, ...noMutator } = mutation(1);
    c["mutations"] = [noMutator];
    expect(errorOf(parseCluster(c))).toContain("missing field(s) mutator");
  });

  it("rejects a wrong baseline status enum", () => {
    const c = clusterInput(1);
    c["mutations"] = [{ ...mutation(1), baselineStatus: "KILLED" }];
    expect(errorOf(parseCluster(c))).toContain("baselineStatus");
  });

  it("rejects duplicate mutation keys", () => {
    const c = clusterInput(2);
    c["mutations"] = [mutation(1), { ...mutation(2), key: "k1" }];
    expect(errorOf(parseCluster(c))).toContain('duplicate mutation key "k1"');
  });

  it("rejects mutations of a different method, class or descriptor", () => {
    for (const patch of [{ method: "other" }, { className: "x.Y" }, { descriptor: "()V" }]) {
      const c = clusterInput(1);
      c["mutations"] = [{ ...mutation(1), ...patch }];
      expect(parseCluster(c).ok).toBe(false);
    }
  });

  it("rejects bad indexes and lines", () => {
    for (const patch of [{ indexes: [1.5] }, { indexes: [-1] }, { indexes: "1" }, { line: -1 }, { line: "4" }]) {
      const c = clusterInput(1);
      c["mutations"] = [{ ...mutation(1), ...patch }];
      expect(parseCluster(c).ok).toBe(false);
    }
  });

  it("rejects empty identity strings", () => {
    expect(parseCluster({ ...clusterInput(), id: "" }).ok).toBe(false);
  });
});

describe("parseTestBrief", () => {
  it("accepts a well-formed write brief", () => {
    const r = parseTestBrief(briefInput(), cluster());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.mutationAssessments).toHaveLength(2);
  });

  it("accepts a defer brief with a reason", () => {
    expect(parseTestBrief({ ...briefInput(), decision: "defer", deferReason: "needs review" }, cluster()).ok).toBe(true);
  });

  it("requires a defer reason for defer and none for write", () => {
    expect(errorOf(parseTestBrief({ ...briefInput(), decision: "defer" }, cluster()))).toContain("deferReason");
    expect(errorOf(parseTestBrief({ ...briefInput(), deferReason: "why" }, cluster()))).toContain("deferReason");
  });

  it("rejects extra and missing fields", () => {
    expect(errorOf(parseTestBrief({ ...briefInput(), note: "hi" }, cluster()))).toContain("unexpected field(s) note");
    const { contract: _c, ...noContract } = briefInput();
    expect(errorOf(parseTestBrief(noContract, cluster()))).toContain("missing field(s) contract");
    const b = briefInput();
    b["suggestedCases"] = [{ input: "a", expected: "b", rationale: "c", more: 1 }];
    expect(parseTestBrief(b, cluster()).ok).toBe(false);
    b["suggestedCases"] = [];
    b["contract"] = [{ sourceId: "s", quote: "q" }];
    expect(parseTestBrief(b, cluster()).ok).toBe(false);
  });

  it("rejects wrong enums", () => {
    expect(parseTestBrief({ ...briefInput(), decision: "maybe" }, cluster()).ok).toBe(false);
    const b = briefInput();
    b["mutationAssessments"] = [
      { key: "k1", assessment: "sure", reason: "r" },
      { key: "k2", assessment: "uncertain", reason: "r" },
    ];
    expect(errorOf(parseTestBrief(b, cluster()))).toContain("assessment");
  });

  it("rejects a brief for another cluster", () => {
    expect(errorOf(parseTestBrief({ ...briefInput(), clusterId: "c2" }, cluster()))).toContain("clusterId");
  });

  it("rejects assessments that miss a mutation", () => {
    const b = briefInput();
    b["mutationAssessments"] = [{ key: "k1", assessment: "uncertain", reason: "r" }];
    expect(errorOf(parseTestBrief(b, cluster()))).toContain('"k2"');
    b["mutationAssessments"] = [];
    expect(parseTestBrief(b, cluster()).ok).toBe(false);
  });

  it("rejects assessments for keys outside the cluster", () => {
    const b = briefInput();
    b["mutationAssessments"] = [
      { key: "k1", assessment: "uncertain", reason: "r" },
      { key: "k2", assessment: "uncertain", reason: "r" },
      { key: "k9", assessment: "uncertain", reason: "r" },
    ];
    expect(errorOf(parseTestBrief(b, cluster()))).toContain('"k9"');
  });

  it("rejects duplicate assessment keys even when the count matches", () => {
    const b = briefInput();
    b["mutationAssessments"] = [
      { key: "k1", assessment: "uncertain", reason: "r" },
      { key: "k1", assessment: "uncertain", reason: "r" },
    ];
    expect(errorOf(parseTestBrief(b, cluster()))).toContain("duplicate assessment key");
  });
});

describe("parseAuditVerdict", () => {
  it("accepts a well-formed verdict", () => {
    const r = parseAuditVerdict(auditInput());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.label).toBe("llm-judgement");
  });

  it("accepts a fail-closed verdict with no assertions", () => {
    const r = parseAuditVerdict({
      ...auditInput(),
      assertions: [],
      overall: "UNCERTAIN",
      failClosedReason: "malformed model output",
    });
    expect(r.ok).toBe(true);
  });

  it("rejects extra and missing fields at every level", () => {
    expect(parseAuditVerdict({ ...auditInput(), extra: 1 }).ok).toBe(false);
    const { model: _m, ...noModel } = auditInput();
    expect(errorOf(parseAuditVerdict(noModel))).toContain("missing field(s) model");
    const a = auditInput();
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), extra: 1 }];
    expect(parseAuditVerdict(a).ok).toBe(false);
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), quotes: [{ ...quote(), extra: 1 }] }];
    expect(parseAuditVerdict(a).ok).toBe(false);
    const { verified: _v, ...noVerified } = quote();
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), quotes: [noVerified] }];
    expect(errorOf(parseAuditVerdict(a))).toContain("verified");
  });

  it("rejects wrong enums and label", () => {
    expect(parseAuditVerdict({ ...auditInput(), label: "verified" }).ok).toBe(false);
    expect(parseAuditVerdict({ ...auditInput(), overall: "HELD" }).ok).toBe(false);
    const a = auditInput();
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), disposition: "MAYBE" }];
    expect(parseAuditVerdict(a).ok).toBe(false);
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), quotes: [{ ...quote(), sourceKind: "blog" }] }];
    expect(errorOf(parseAuditVerdict(a))).toContain("sourceKind");
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), quotes: [{ ...quote(), verified: "yes" }] }];
    expect(parseAuditVerdict(a).ok).toBe(false);
  });

  it("reads unsourcedFacts when present, reads an older audit without it as empty, and refuses facts on SUPPORTED", () => {
    const old = parseAuditVerdict(auditInput());
    expect(old.ok && old.value.assertions.map((x) => x.unsourcedFacts)).toEqual([[], []]);
    const a = auditInput();
    a["assertions"] = [{ ...assertion("a1", "UNCERTAIN"), unsourcedFacts: ["AD is Andorra"] }];
    a["overall"] = "UNCERTAIN";
    a["failClosedReason"] = "unsure";
    const held = parseAuditVerdict(a);
    expect(held.ok && held.value.assertions[0]?.unsourcedFacts).toEqual(["AD is Andorra"]);
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), unsourcedFacts: ["AD is Andorra"] }];
    a["overall"] = "SUPPORTED";
    a["failClosedReason"] = null;
    expect(errorOf(parseAuditVerdict(a))).toContain("unsourced facts cannot be SUPPORTED");
    a["assertions"] = [{ ...assertion("a1", "SUPPORTED"), unsourcedFacts: "none" }];
    expect(parseAuditVerdict(a).ok).toBe(false);
    a["assertions"] = [{ ...assertion("a1", "UNCERTAIN"), unsourcedFacts: [" "] }];
    expect(parseAuditVerdict(a).ok).toBe(false);
  });

  it("rejects duplicate assertion ids", () => {
    const a = auditInput();
    a["assertions"] = [assertion("a1", "SUPPORTED"), assertion("a1", "SUPPORTED")];
    expect(errorOf(parseAuditVerdict(a))).toContain("duplicate assertionId");
  });

  it("rejects an overall that disagrees with the assertions", () => {
    const a = auditInput();
    a["assertions"] = [assertion("a1", "SUPPORTED"), assertion("a2", "CONTRADICTS")];
    expect(errorOf(parseAuditVerdict(a))).toContain("CONTRADICTS");
    expect(parseAuditVerdict({ ...auditInput(), assertions: [] }).ok).toBe(false);
  });

  it("rejects a fail-closed reason on a SUPPORTED verdict", () => {
    expect(parseAuditVerdict({ ...auditInput(), failClosedReason: "oops" }).ok).toBe(false);
  });

  it("rejects a bad candidate hash", () => {
    for (const bad of ["abc", "A".repeat(64), 5]) {
      expect(parseAuditVerdict({ ...auditInput(), candidateSha256: bad }).ok).toBe(false);
    }
  });
});
