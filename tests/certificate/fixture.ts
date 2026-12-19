import type {
  AuditVerdict,
  Candidate,
  Cluster,
  CostRecord,
  MutationRef,
  SourceDoc,
  VerifyVerdict,
} from "../../src/contracts.js";
import type { BaselineEntry, CertificateInput } from "../../src/certificate/certificate.js";
import { sha256Of } from "../../src/certificate/certificate.js";
import { compareCodeUnits } from "../../src/compare.js";
import { mutationKey } from "../../src/pit/identity.js";
import { mutationXml, reportXml } from "../pit/fixtures.js";

export const CLASS_NAME = "org.example.Calc";
export const METHOD = "atLeastTen";
export const DESCRIPTOR = "(I)Z";
export const TEST_CLASS = "CalcGraveyardTest";
export const TEST_PATH = "src/test/java/org/example/CalcGraveyardTest.java";
export const BASE_COMMIT = "a".repeat(40);
export const FINAL_COMMIT = "b".repeat(40);
export const BOUNDARY = "org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator";
export const NEGATE = "org.pitest.mutationtest.engine.gregor.mutators.NegateConditionalsMutator";
export const OLD_KILLER = "org.example.CalcTest.other(org.example.CalcTest)";
export const NEW_KILLER = `org.example.${TEST_CLASS}.boundary(org.example.${TEST_CLASS})`;

export const TEST_CONTENT = [
  "package org.example;",
  "",
  "import static org.junit.jupiter.api.Assertions.assertTrue;",
  "",
  "import org.junit.jupiter.api.Test;",
  "",
  `class ${TEST_CLASS} {`,
  "  // Javadoc of Calc.atLeastTen: true when the value is at least 10.",
  "  @Test",
  "  void boundary() {",
  "    assertTrue(new Calc().atLeastTen(10));",
  "  }",
  "}",
  "",
].join("\n");

export const SOURCE_TEXT = "/** Returns true when the value is at least 10, and false below. */\nboolean atLeastTen(int v);\n";
export const QUOTE = "true when the value is at least 10";

/** A unified diff that creates `path` with `content`. */
export function newFilePatch(path: string, content: string): string {
  const lines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..1234567",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function mutationRef(index: number, indexes: number, mutator: string, baselineStatus: "SURVIVED" | "NO_COVERAGE"): MutationRef {
  const idx = [indexes];
  const key = mutationKey({ mutatedClass: CLASS_NAME, mutatedMethod: METHOD, methodDescription: DESCRIPTOR, indexes: idx, mutator });
  return {
    key,
    displayId: key.slice(0, 10),
    className: CLASS_NAME,
    method: METHOD,
    descriptor: DESCRIPTOR,
    indexes: idx,
    mutator,
    line: 10 + index,
    description: `changed conditional boundary ${index}`,
    baselineStatus,
  };
}

/** A survivor of the same class in another method: killed by the same test, but outside the cluster. */
export const OTHER_METHOD = "isNegative";
export const ADDITIONAL_MUTATION: MutationRef = (() => {
  const mutator = NEGATE;
  const indexes = [3];
  const key = mutationKey({ mutatedClass: CLASS_NAME, mutatedMethod: OTHER_METHOD, methodDescription: DESCRIPTOR, indexes, mutator });
  return {
    key,
    displayId: key.slice(0, 10),
    className: CLASS_NAME,
    method: OTHER_METHOD,
    descriptor: DESCRIPTOR,
    indexes,
    mutator,
    line: 30,
    description: "negated conditional in the other method",
    baselineStatus: "SURVIVED" as const,
  };
})();

export const CLAIMED_MUTATION = mutationRef(1, 5, BOUNDARY, "SURVIVED");
export const REMAINING_MUTATION = mutationRef(2, 9, NEGATE, "NO_COVERAGE");

export const CLUSTER: Cluster = {
  id: "cluster-1",
  className: CLASS_NAME,
  method: METHOD,
  descriptor: DESCRIPTOR,
  mutations: [CLAIMED_MUTATION, REMAINING_MUTATION],
};

export function makeCandidate(content: string = TEST_CONTENT): Candidate {
  return {
    clusterId: CLUSTER.id,
    className: CLASS_NAME,
    testPath: TEST_PATH,
    testClassName: TEST_CLASS,
    content,
    contentSha256: sha256Of(content),
    baseCommit: BASE_COMMIT,
    previousContent: null,
    round: 1,
    tirionSessionId: "sess_1234",
  };
}

export function makeSource(): SourceDoc {
  return {
    id: "src-1",
    kind: "javadoc",
    title: "Calc.atLeastTen",
    location: "src/main/java/org/example/Calc.java",
    revision: BASE_COMMIT,
    sha256: sha256Of(SOURCE_TEXT),
    text: SOURCE_TEXT,
  };
}

export function makeAudit(candidateSha: string): AuditVerdict {
  return {
    candidateSha256: candidateSha,
    model: "auditor-model-x",
    assertions: [
      {
        assertionId: "a1",
        line: 11,
        code: "assertTrue(new Calc().atLeastTen(10))",
        expected: "true",
        quotes: [{ sourceId: "src-1", quote: QUOTE, location: "line 1", verified: true, sourceKind: "javadoc" }],
        explanation: "The Javadoc says ten itself is included.",
        disposition: "SUPPORTED",
        unsourcedFacts: [],
      },
    ],
    overall: "SUPPORTED",
    failClosedReason: null,
    label: "llm-judgement",
  };
}

export function makeVerdict(): VerifyVerdict {
  const run = (index: number) => ({ index, testsRun: 3, failures: 0, errors: 0, skipped: 0, testNames: [`org.example.${TEST_CLASS}.boundary`], durationMs: 100 });
  return {
    passed: true,
    stage: "complete",
    reasons: [],
    policyFindings: [],
    runs: [run(1), run(2), run(3)],
    suite: { testsRun: 120, failures: 0, errors: 0, skipped: 0, checks: ["mvn verify"], exitCode: 0, durationMs: 5000 },
    mutations: [
      { key: CLAIMED_MUTATION.key, before: "SURVIVED", after: "KILLED", killingTests: [OLD_KILLER, NEW_KILLER].sort(compareCodeUnits), killedByNewTest: true },
      { key: REMAINING_MUTATION.key, before: "NO_COVERAGE", after: "NO_COVERAGE", killingTests: [], killedByNewTest: false },
    ],
    newlyKilled: [CLAIMED_MUTATION.key],
    imageDigest: `sha256:${"c".repeat(64)}`,
    productionTreeHash: "d".repeat(40),
    artifacts: [],
  };
}

export function makeAdditionalOutcome(): VerifyVerdict["mutations"][number] {
  return { key: ADDITIONAL_MUTATION.key, before: "SURVIVED", after: "KILLED", killingTests: [NEW_KILLER], killedByNewTest: true };
}

export function makePitXml(withAdditional = false): string {
  const claimed = mutationXml({
    status: "KILLED",
    mutatedClass: CLASS_NAME,
    mutatedMethod: METHOD,
    methodDescription: DESCRIPTOR,
    mutator: BOUNDARY,
    indexes: ["5"],
    killingTests: [OLD_KILLER, NEW_KILLER].sort(compareCodeUnits).join("|"),
  });
  const remaining = mutationXml({
    status: "NO_COVERAGE",
    detected: "false",
    numberOfTestsRun: "0",
    mutatedClass: CLASS_NAME,
    mutatedMethod: METHOD,
    methodDescription: DESCRIPTOR,
    mutator: NEGATE,
    indexes: ["9"],
    killingTests: "",
  });
  const additional = mutationXml({
    status: "KILLED",
    mutatedClass: CLASS_NAME,
    mutatedMethod: OTHER_METHOD,
    methodDescription: DESCRIPTOR,
    mutator: NEGATE,
    indexes: ["3"],
    killingTests: NEW_KILLER,
  });
  return reportXml(withAdditional ? [claimed, remaining, additional] : [claimed, remaining], " partial='true'");
}

function baselineEntry(m: MutationRef): BaselineEntry {
  return { key: m.key, status: m.baselineStatus, className: m.className, method: m.method, descriptor: m.descriptor, mutator: m.mutator, line: m.line };
}

export function makeCosts(): CostRecord[] {
  const base = {
    item: "wi_1",
    provider: "tirion" as const,
    configuredModel: "writer-model",
    servedModels: ["writer-model"],
    sessionId: "sess_1234",
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    startedAt: "2026-12-17T10:00:00.000Z",
    finishedAt: "2026-12-17T10:01:00.000Z",
    outcome: "ok" as const,
  };
  return [
    { ...base, callId: "c1", agent: "writer", costUsd: 0.25, costSource: "local_estimate" },
    { ...base, callId: "c2", agent: "auditor", provider: "claude-cli", costUsd: null, costSource: "unknown" },
  ];
}

/** The input of a test that also kills a survivor outside its cluster, and has one method that kills nothing new. */
export function makeInputWithAdditional(overrides: Partial<CertificateInput> = {}): CertificateInput {
  return makeInput({
    pitXml: makePitXml(true),
    baselineEntries: [...CLUSTER.mutations, ADDITIONAL_MUTATION].map(baselineEntry),
    additionalKills: [{ ref: ADDITIONAL_MUTATION, outcome: makeAdditionalOutcome() }],
    nonKillingTests: ["extraCase"],
    ...overrides,
  });
}

export function makeInput(overrides: Partial<CertificateInput> = {}): CertificateInput {
  const candidate = makeCandidate();
  return {
    campaign: "camp-1",
    item: "wi_1",
    cluster: CLUSTER,
    target: { repository: "https://github.com/example/calc", upstream: "https://github.com/apache/calc", baseCommit: BASE_COMMIT },
    finalCandidateCommit: FINAL_COMMIT,
    candidate,
    patch: newFilePatch(TEST_PATH, candidate.content),
    verdict: makeVerdict(),
    audit: makeAudit(candidate.contentSha256),
    sources: [makeSource()],
    verifier: {
      baseImageDigest: `sha256:${"e".repeat(64)}`,
      jdk: "17.0.9",
      maven: "3.9.6",
      pit: "1.15.0",
      junitPlugin: "1.2.1",
      mutators: "DEFAULTS",
      commands: ["mvn -o test", "pit --targetClasses org.example.Calc"],
    },
    dockerfile: "FROM scratch\n",
    jobScript: "#!/bin/sh\necho job\n",
    baselineEntries: CLUSTER.mutations.map(baselineEntry),
    pitXml: makePitXml(),
    surefire: [{ name: "original-1", text: "Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n" }, { name: "suite", text: "Tests run: 120, Failures: 0, Errors: 0, Skipped: 0\n" }],
    tirionServedModels: ["writer-model"],
    costs: makeCosts(),
    ...overrides,
  };
}
