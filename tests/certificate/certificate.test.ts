import { describe, expect, it } from "vitest";
import {
  buildCertificate,
  certificateIdOf,
  CertificateBuildError,
  certificateJson,
  inspectPatch,
  MARKDOWN_RULE,
  parseCertificate,
  patchProblems,
  renderMarkdown,
  sourceContainsQuote,
  summarizeCosts,
  withExternal,
  type CertificateBody,
  type ExternalRecord,
} from "../../src/certificate/certificate.js";
import { canonicalize } from "../../src/certificate/jcs.js";
import { verifyQuote } from "../../src/sources/quote.js";
import type { CostRecord } from "../../src/contracts.js";
import { createHash } from "node:crypto";
import {
  ADDITIONAL_MUTATION,
  CLAIMED_MUTATION,
  FINAL_COMMIT,
  makeAdditionalOutcome,
  makeAudit,
  makeCandidate,
  makeCosts,
  makeInput,
  makeInputWithAdditional,
  makePitXml,
  makeVerdict,
  newFilePatch,
  NEW_KILLER,
  OLD_KILLER,
  TEST_CONTENT,
  TEST_PATH,
} from "./fixture.js";

function problemsOf(build: () => unknown): string {
  try {
    build();
  } catch (error) {
    expect(error).toBeInstanceOf(CertificateBuildError);
    return (error as CertificateBuildError).problems.join(" | ");
  }
  throw new Error("expected the build to be refused");
}

/** Same data, members inserted in the opposite order at every depth. */
function reversed<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reversed) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)])) as T;
  }
  return value;
}

describe("certificate id", () => {
  it("is sha256 of the JCS body, stored outside the body", () => {
    const built = buildCertificate(makeInput());
    const expected = createHash("sha256").update(canonicalize(built.document.body)).digest("hex");
    expect(built.certificateId).toBe(expected);
    expect(built.document.certificate_id).toBe(expected);
    expect(Object.keys(built.document.body)).not.toContain("certificate_id");
  });

  it("is stable across builds and independent of member order", () => {
    const a = buildCertificate(makeInput());
    const b = buildCertificate(makeInput());
    expect(a.certificateId).toBe(b.certificateId);
    expect(certificateIdOf(reversed(a.document.body))).toBe(a.certificateId);
  });

  it("changes when any body field changes", () => {
    const { body } = buildCertificate(makeInput()).document;
    const id = certificateIdOf(body);
    const mutations: Array<(b: CertificateBody) => CertificateBody> = [
      (b) => ({ ...b, campaign: "other" }),
      (b) => ({ ...b, target: { ...b.target, productionTreeHash: "0".repeat(40) } }),
      (b) => ({ ...b, test: { ...b.test, sha256: "0".repeat(64) } }),
      (b) => ({ ...b, verifier: { ...b.verifier, pit: "9.9.9" } }),
      (b) => ({ ...b, claimed: b.claimed.map((m) => ({ ...m, after: "SURVIVED" })) }),
      (b) => ({ ...b, remaining: [] }),
      (b) => ({ ...b, audit: { ...b.audit, model: "other" } }),
      (b) => ({ ...b, costs: [] }),
      (b) => ({ ...b, artifacts: b.artifacts.slice(1) }),
    ];
    for (const mutate of mutations) {
      expect(certificateIdOf(mutate(body))).not.toBe(id);
    }
  });

  it("does not depend on the external block", () => {
    const built = buildCertificate(makeInput());
    const external: ExternalRecord = { state: "recorded", sonarProject: "p", pullRequest: 3, analysis: null, head: FINAL_COMMIT, status: "OK", checkedAt: "2026-12-17T12:00:00Z", url: null };
    expect(withExternal(built.document, external).certificate_id).toBe(built.certificateId);
  });
});

describe("what a certificate holds", () => {
  it("separates claimed and remaining mutations with honest states and sorted killing tests", () => {
    const { body } = buildCertificate(makeInput()).document;
    expect(body.claimed.map((m) => m.key)).toEqual([CLAIMED_MUTATION.key]);
    expect(body.claimed[0]?.before).toBe("SURVIVED");
    expect(body.claimed[0]?.after).toBe("KILLED");
    expect(body.remaining).toHaveLength(1);
    expect(body.remaining[0]?.after).toBe("NO_COVERAGE");
    expect(body.remaining[0]?.killingTests).toEqual([]);
  });

  it("archives every artifact it hashes, with the audit quote's source location, revision and sha256", () => {
    const built = buildCertificate(makeInput());
    for (const artifact of built.document.body.artifacts) {
      const file = built.files.get(artifact.path);
      expect(file, artifact.path).toBeDefined();
      expect(createHash("sha256").update(file ?? "").digest("hex")).toBe(artifact.sha256);
    }
    const quote = built.document.body.audit.assertions[0]?.quotes[0];
    expect(quote?.sourceLocation).toBe("src/main/java/org/example/Calc.java");
    expect(quote?.revision).toHaveLength(40);
    expect(quote?.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(built.files.get(quote?.sourceArtifact ?? "")?.toString("utf8")).toContain("at least 10");
  });

  it("keeps an unknown cost as null and never as zero", () => {
    const costs = buildCertificate(makeInput()).document.body.costs;
    const auditor = costs.find((c) => c.agent === "auditor");
    expect(auditor).toMatchObject({ calls: 1, unknownCalls: 1, totalUsd: null, knownUsd: 0 });
    expect(costs.find((c) => c.agent === "writer")).toMatchObject({ totalUsd: 0.25, unknownCalls: 0 });
  });

  it("sums costs without floating point drift", () => {
    const base = makeCosts()[0] as CostRecord;
    const records = [0.1, 0.2, 0.3].map((costUsd, i) => ({ ...base, callId: `x${i}`, costUsd }));
    expect(summarizeCosts(records)[0]?.totalUsd).toBe(0.6);
  });
});

describe("a certificate is refused when evidence is missing or inconsistent", () => {
  it("rejects an unverified quote and an audit that is not SUPPORTED", () => {
    const candidate = makeCandidate();
    const audit = makeAudit(candidate.contentSha256);
    const [first] = audit.assertions;
    if (first === undefined) throw new Error("fixture");
    const unverified = { ...audit, assertions: [{ ...first, quotes: first.quotes.map((q) => ({ ...q, verified: false })) }] };
    expect(problemsOf(() => buildCertificate(makeInput({ audit: unverified })))).toContain("not verified");
    const uncertain = { ...audit, assertions: [{ ...first, disposition: "UNCERTAIN" as const }], overall: "UNCERTAIN" as const, failClosedReason: "unsure" };
    expect(problemsOf(() => buildCertificate(makeInput({ audit: uncertain })))).toContain("not SUPPORTED");
  });

  it("rejects a quote that is not in the pinned source", () => {
    const audit = makeAudit(makeCandidate().contentSha256);
    const [first] = audit.assertions;
    if (first === undefined) throw new Error("fixture");
    const forged = { ...audit, assertions: [{ ...first, quotes: first.quotes.map((q) => ({ ...q, quote: "always returns true" })) }] };
    expect(problemsOf(() => buildCertificate(makeInput({ audit: forged })))).toContain("quote is not in source");
  });

  it("checks quotes with the Auditor's own rule: stars and whitespace normalised, at least 12 characters", () => {
    const source = "/**\n * Returns true when the value\n * is at least 10, and false below.\n */\n";
    expect(sourceContainsQuote(source, "true when the value is at least 10")).toBe(true);
    expect(sourceContainsQuote(source, "true  when\nthe value")).toBe(true);
    expect(sourceContainsQuote(source, "true when")).toBe(false);
    expect(sourceContainsQuote(source, "          ")).toBe(false);
    expect(sourceContainsQuote(source, "True when the value")).toBe(false);
    for (const quote of ["true when the value is at least 10", "false below."]) {
      expect(verifyQuote({ text: source }, quote) !== null).toBe(sourceContainsQuote(source, quote));
    }
  });

  it("rejects an audit of another candidate revision", () => {
    expect(problemsOf(() => buildCertificate(makeInput({ audit: makeAudit("f".repeat(64)) })))).toContain("different candidate revision");
  });

  it("rejects a patch that touches more than the one test file", () => {
    const patch = `${newFilePatch(TEST_PATH, TEST_CONTENT)}${newFilePatch("pom.xml", "<project/>\n")}`;
    const text = problemsOf(() => buildCertificate(makeInput({ patch })));
    expect(text).toContain("touches 2 files");
    expect(text).toContain("pom.xml");
  });

  it("rejects a patch that creates different content than the candidate", () => {
    const patch = newFilePatch(TEST_PATH, `${TEST_CONTENT}// extra\n`);
    expect(problemsOf(() => buildCertificate(makeInput({ patch })))).toContain("different content");
  });

  it("rejects claims the verification does not support", () => {
    const verdict = makeVerdict();
    const survived = { ...verdict, mutations: verdict.mutations.map((m) => (m.killedByNewTest ? { ...m, after: "SURVIVED" } : m)) };
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: survived })))).toContain("claimed as killed");
    const notNamed = { ...verdict, mutations: verdict.mutations.map((m) => (m.killedByNewTest ? { ...m, killingTests: ["org.example.CalcTest.other(org.example.CalcTest)"] } : m)) };
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: notNamed })))).toContain("claimed as killed");
    const none = { ...verdict, mutations: verdict.mutations.map((m) => ({ ...m, killedByNewTest: false })), newlyKilled: [] };
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: none })))).toContain("no mutation is claimed");
  });

  it("rejects a verdict that is not a complete pass or lacks three clean runs", () => {
    const verdict = makeVerdict();
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: { ...verdict, passed: false } })))).toContain("not a complete pass");
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: { ...verdict, runs: verdict.runs.slice(1) } })))).toContain("original runs");
    const skipped = { ...verdict, runs: verdict.runs.map((r) => ({ ...r, skipped: 1 })) };
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: skipped })))).toContain("not a clean real pass");
    expect(problemsOf(() => buildCertificate(makeInput({ verdict: { ...verdict, suite: null } })))).toContain("suite");
  });

  it("rejects a PIT report that disagrees with the recorded outcomes", () => {
    const input = makeInput();
    const wrong = input.pitXml.replace("status='KILLED'", "status='SURVIVED'");
    expect(problemsOf(() => buildCertificate(makeInput({ pitXml: wrong })))).toContain("PIT report");
    expect(problemsOf(() => buildCertificate(makeInput({ pitXml: "<mutations" })))).toContain("cannot be used");
  });

  it("rejects missing baseline entries, bad commits and an unsafe surefire name", () => {
    expect(problemsOf(() => buildCertificate(makeInput({ baselineEntries: [] })))).toContain("baseline entries");
    expect(problemsOf(() => buildCertificate(makeInput({ finalCandidateCommit: "abc" })))).toContain("final candidate commit");
    expect(problemsOf(() => buildCertificate(makeInput({ surefire: [{ name: "../x", text: "t" }] })))).toContain("plain file name");
  });

  it("rejects a candidate whose hash does not match its content", () => {
    const candidate = { ...makeCandidate(), contentSha256: "0".repeat(64) };
    expect(problemsOf(() => buildCertificate(makeInput({ candidate })))).toContain("candidate hash");
  });
});

describe("additional kills, test methods that kill nothing new, and unsourced facts", () => {
  it("states other survivors of the class killed by the same test, like the claimed ones", () => {
    const built = buildCertificate(makeInputWithAdditional());
    const { body } = built.document;
    expect(body.claimed.map((m) => m.key)).toEqual([CLAIMED_MUTATION.key]);
    expect(body.additionalKills).toEqual([
      expect.objectContaining({ key: ADDITIONAL_MUTATION.key, method: ADDITIONAL_MUTATION.method, before: "SURVIVED", after: "KILLED", killingTests: [NEW_KILLER] }),
    ]);
    expect(body.nonKillingTests).toEqual(["extraCase"]);
    expect(certificateIdOf(body)).not.toBe(buildCertificate(makeInput()).certificateId);
    expect(built.markdown).toContain("## Additional kills");
    expect(built.markdown).toContain(ADDITIONAL_MUTATION.displayId);
    expect(built.markdown).toContain("## New test methods that kill nothing new");
    expect(built.markdown).toContain("`extraCase`");
    expect(built.markdown).toContain("did not reject the test");
  });

  it("always carries both fields, empty when there is nothing to report", () => {
    const built = buildCertificate(makeInput());
    expect(built.document.body.additionalKills).toEqual([]);
    expect(built.document.body.nonKillingTests).toEqual([]);
    expect(built.markdown).toContain("## Additional kills");
    expect(built.markdown).not.toContain("kill nothing new");
  });

  it("refuses an additional kill the verification does not show", () => {
    const outcome = makeAdditionalOutcome();
    const survived = makeInputWithAdditional({ additionalKills: [{ ref: ADDITIONAL_MUTATION, outcome: { ...outcome, after: "SURVIVED" } }] });
    expect(problemsOf(() => buildCertificate(survived))).toContain("KILLED by the new test is not shown");
    const oldKiller = makeInputWithAdditional({ additionalKills: [{ ref: ADDITIONAL_MUTATION, outcome: { ...outcome, killingTests: [OLD_KILLER] } }] });
    expect(problemsOf(() => buildCertificate(oldKiller))).toContain("KILLED by the new test is not shown");
    const wrongBefore = makeInputWithAdditional({ additionalKills: [{ ref: ADDITIONAL_MUTATION, outcome: { ...outcome, before: "NO_COVERAGE" } }] });
    expect(problemsOf(() => buildCertificate(wrongBefore))).toContain("differs from its baseline status");
  });

  it("refuses an additional kill that is in the cluster, repeated, or of another class", () => {
    const outcome = makeAdditionalOutcome();
    const entry = { ref: ADDITIONAL_MUTATION, outcome };
    expect(problemsOf(() => buildCertificate(makeInputWithAdditional({ additionalKills: [entry, entry] })))).toContain("listed twice");
    const inCluster = { ref: CLAIMED_MUTATION, outcome: { ...outcome, key: CLAIMED_MUTATION.key } };
    expect(problemsOf(() => buildCertificate(makeInputWithAdditional({ additionalKills: [inCluster] })))).toContain("belongs to the cluster");
    const other = { ref: { ...ADDITIONAL_MUTATION, className: "org.example.Other" }, outcome };
    expect(problemsOf(() => buildCertificate(makeInputWithAdditional({ additionalKills: [other] })))).toContain("is not a mutation of");
    const mismatch = { ref: ADDITIONAL_MUTATION, outcome: { ...outcome, key: "f".repeat(64) } };
    expect(problemsOf(() => buildCertificate(makeInputWithAdditional({ additionalKills: [mismatch] })))).toContain("another mutation");
  });

  it("checks the additional kill against the archived PIT report and the baseline entries", () => {
    expect(problemsOf(() => buildCertificate(makeInputWithAdditional({ pitXml: makePitXml(false) })))).toContain("PIT report does not show mutation");
    const noBaseline = makeInputWithAdditional({ baselineEntries: makeInput().baselineEntries });
    expect(problemsOf(() => buildCertificate(noBaseline))).toContain("baseline entries lack mutation");
  });

  it("records the unsourced facts of each assertion and renders them", () => {
    const built = buildCertificate(makeInput());
    expect(built.document.body.audit.assertions[0]?.unsourcedFacts).toEqual([]);
    expect(built.markdown).toContain("unsourced facts: none");
    expect(built.files.get("artifacts/audit.json")?.toString("utf8")).toContain("\"unsourcedFacts\": []");
  });

  it("refuses a SUPPORTED assertion that still depends on an unsourced fact", () => {
    const audit = makeAudit(makeCandidate().contentSha256);
    const [first] = audit.assertions;
    if (first === undefined) throw new Error("fixture");
    const forged = { ...audit, assertions: [{ ...first, unsourcedFacts: ["AD is the code of Andorra"] }] };
    expect(problemsOf(() => buildCertificate(makeInput({ audit: forged })))).toContain("depends on facts no source states");
  });

  it("parses a certificate that has the new fields, and one that lacks them without inventing them", () => {
    const doc = JSON.parse(JSON.stringify(buildCertificate(makeInputWithAdditional()).document)) as Record<string, any>;
    const parsed = parseCertificate(doc);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.body.additionalKills).toHaveLength(1);
      expect(parsed.value.body.nonKillingTests).toEqual(["extraCase"]);
    }
    delete doc["body"].additionalKills;
    delete doc["body"].nonKillingTests;
    for (const a of doc["body"].audit.assertions) delete a.unsourcedFacts;
    const old = parseCertificate(doc);
    expect(old.ok).toBe(true);
    if (old.ok) {
      expect(Object.keys(old.value.body)).not.toContain("additionalKills");
      expect(Object.keys(old.value.body)).not.toContain("nonKillingTests");
      expect(Object.keys(old.value.body.audit.assertions[0] ?? {})).not.toContain("unsourcedFacts");
      expect(certificateIdOf(old.value.body)).toBe(certificateIdOf(doc["body"] as CertificateBody));
    }
  });

  it("rejects malformed new fields", () => {
    const doc = JSON.parse(JSON.stringify(buildCertificate(makeInputWithAdditional()).document)) as Record<string, any>;
    doc["body"].additionalKills[0].extra = 1;
    expect(parseCertificate(doc).ok).toBe(false);
    const doc2 = JSON.parse(JSON.stringify(buildCertificate(makeInput()).document)) as Record<string, any>;
    doc2["body"].nonKillingTests = "x";
    expect(parseCertificate(doc2).ok).toBe(false);
  });
});

describe("patch inspection", () => {
  it("accepts a plain new file and reconstructs its content", () => {
    const inspection = inspectPatch(newFilePatch(TEST_PATH, TEST_CONTENT));
    expect(inspection.problems).toEqual([]);
    expect(inspection.files).toEqual([{ path: TEST_PATH, isNew: true, newContent: TEST_CONTENT }]);
  });

  it("accepts an additive modification of the one test file", () => {
    const patch = [
      `diff --git a/${TEST_PATH} b/${TEST_PATH}`,
      "index 1234567..89abcde 100644",
      `--- a/${TEST_PATH}`,
      `+++ b/${TEST_PATH}`,
      "@@ -1,2 +1,3 @@",
      " a",
      "+b",
      " c",
      "",
    ].join("\n");
    expect(patchProblems(patch, TEST_PATH)).toEqual([]);
  });

  it("is not fooled by content lines that look like headers", () => {
    const content = "diff --git a/pom.xml b/pom.xml\n--- a/pom.xml\n+++ b/pom.xml\n@@ -1 +1 @@\n";
    expect(patchProblems(newFilePatch(TEST_PATH, content), TEST_PATH)).toEqual([]);
  });

  it.each([
    ["a deletion", "diff --git a/x.java b/x.java\ndeleted file mode 100644\nindex 1234567..0000000\n--- a/x.java\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n"],
    ["a rename", "diff --git a/x.java b/y.java\nsimilarity index 100%\nrename from x.java\nrename to y.java\n"],
    ["a symlink", "diff --git a/x.java b/x.java\nnew file mode 120000\nindex 0000000..1234567\n--- /dev/null\n+++ b/x.java\n@@ -0,0 +1 @@\n+target\n"],
    ["a mode change", "diff --git a/x.java b/x.java\nold mode 100644\nnew mode 100755\n"],
    ["a binary patch", "diff --git a/x.java b/x.java\nindex 1234567..89abcde 100644\nGIT binary patch\nliteral 1\n"],
    ["a parent path", "diff --git a/../x.java b/../x.java\nnew file mode 100644\n--- /dev/null\n+++ b/../x.java\n@@ -0,0 +1 @@\n+a\n"],
    ["text before the diff", "hello\ndiff --git a/x.java b/x.java\n"],
    ["a truncated hunk", `diff --git a/${TEST_PATH} b/${TEST_PATH}\nnew file mode 100644\n--- /dev/null\n+++ b/${TEST_PATH}\n@@ -0,0 +1,3 @@\n+a\n`],
  ])("refuses %s", (_label, patch) => {
    expect(patchProblems(patch, TEST_PATH).length).toBeGreaterThan(0);
  });

  it("refuses an empty patch", () => {
    expect(patchProblems("", TEST_PATH)).toContain("the patch is empty");
  });
});

describe("provisional flag and rendering", () => {
  it("is provisional with an unavailable external result and says so in the markdown", () => {
    const built = buildCertificate(makeInput());
    expect(built.document.provisional).toBe(true);
    expect(built.document.external.state).toBe("unavailable");
    expect(built.markdown).toContain("PROVISIONAL");
    expect(built.markdown).toContain("**unavailable**");
    expect(built.markdown).toContain("What it does not show");
    expect(built.markdown).toContain("llm-judgement");
  });

  const recorded = (overrides: Partial<Extract<ExternalRecord, { state: "recorded" }>> = {}): ExternalRecord => ({
    state: "recorded",
    sonarProject: "gs-calc",
    pullRequest: 7,
    analysis: "AX1",
    head: FINAL_COMMIT,
    status: "OK",
    checkedAt: "2026-12-17T12:00:00Z",
    url: "https://sonar.example/dashboard?id=gs-calc&pullRequest=7",
    ...overrides,
  });

  it("becomes final only for a passing result on the exact final commit", () => {
    const built = buildCertificate(makeInput({ external: recorded() }));
    expect(built.document.provisional).toBe(false);
    expect(built.markdown).toContain(`Final: SonarQube OK at \`${FINAL_COMMIT}\``);
    expect(built.markdown).toContain("not authenticated by the certificate id");
    expect(built.markdown).toContain("gs-calc");
    expect(buildCertificate(makeInput({ external: recorded({ head: "c".repeat(40) }) })).document.provisional).toBe(true);
    expect(buildCertificate(makeInput({ external: recorded({ status: "ERROR" }) })).document.provisional).toBe(true);
    expect(buildCertificate(makeInput({ external: recorded({ head: "c".repeat(40) }) })).markdown).toContain("DOES NOT MATCH");
  });

  it("records the markdown rule, and the dependency versions when given", () => {
    const plain = buildCertificate(makeInput());
    expect(plain.document.body.markdownRule).toBe(MARKDOWN_RULE);
    expect(plain.document.body.verifier).not.toHaveProperty("commonsTextVersion");
    expect(plain.markdown).toBe(renderMarkdown(plain.document));
    const base = makeInput();
    const withDeps = buildCertificate({ ...base, verifier: { ...base.verifier, commonsTextVersion: "1.14.0", commonsLang3Version: "3.18.0" } });
    expect(withDeps.document.body.verifier).toMatchObject({ commonsTextVersion: "1.14.0", commonsLang3Version: "3.18.0" });
    expect(withDeps.markdown).toContain("commons-text 1.14.0, commons-lang3 3.18.0");
    expect(parseCertificate(JSON.parse(certificateJson(withDeps.document))).ok).toBe(true);
  });

  it("records what reproduction needs: PIT threads, targetClasses and targetTests, covered by the certificate id", () => {
    const base = makeInput();
    const plain = buildCertificate(base);
    expect(plain.document.body.verifier).not.toHaveProperty("threads");
    expect(plain.document.body.verifier).not.toHaveProperty("targetClasses");
    const recorded = { ...base.verifier, commonsTextVersion: "1.14.0", commonsLang3Version: "3.18.0", threads: 4, targetClasses: ["org.example.*"], targetTests: "org.example.*" };
    const built = buildCertificate({ ...base, verifier: recorded });
    expect(built.document.body.verifier).toMatchObject({ threads: 4, targetClasses: ["org.example.*"], targetTests: "org.example.*" });
    expect(built.certificateId).not.toBe(plain.certificateId);
    const parsed = parseCertificate(JSON.parse(certificateJson(built.document)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.body.verifier).toMatchObject({ threads: 4, targetClasses: ["org.example.*"], targetTests: "org.example.*" });
    const bad = JSON.parse(certificateJson(built.document)) as Record<string, any>;
    bad["body"].verifier.threads = 0;
    expect(parseCertificate(bad).ok).toBe(false);
  });

  it("lists claimed and remaining mutations and the replay command", () => {
    const { markdown } = buildCertificate(makeInput());
    expect(markdown).toContain("## Claimed mutations");
    expect(markdown).toContain("NO_COVERAGE");
    expect(markdown).toContain("verify-certificate.sh");
    expect(markdown).toContain("unknown");
  });
});

describe("parseCertificate", () => {
  it("round-trips a built certificate", () => {
    const built = buildCertificate(makeInput());
    const parsed = parseCertificate(JSON.parse(JSON.stringify(built.document)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(certificateIdOf(parsed.value.body)).toBe(built.certificateId);
  });

  it("rejects extra and missing fields, bad hashes and escaping paths", () => {
    const doc = JSON.parse(JSON.stringify(buildCertificate(makeInput()).document)) as Record<string, any>;
    const withEdit = (edit: (d: Record<string, any>) => void) => {
      const copy = JSON.parse(JSON.stringify(doc)) as Record<string, any>;
      edit(copy);
      return parseCertificate(copy);
    };
    expect(withEdit((d) => (d["extra"] = 1)).ok).toBe(false);
    expect(withEdit((d) => delete d["body"].audit).ok).toBe(false);
    expect(withEdit((d) => (d["certificate_id"] = "xyz")).ok).toBe(false);
    expect(withEdit((d) => (d["body"].patch.artifact = "../evil")).ok).toBe(false);
    expect(withEdit((d) => (d["body"].claimed[0].extra = true)).ok).toBe(false);
    expect(withEdit((d) => (d["external"] = { state: "maybe" })).ok).toBe(false);
  });
});
