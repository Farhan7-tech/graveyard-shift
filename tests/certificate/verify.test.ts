import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCertificate,
  certificateIdOf,
  renderMarkdown,
  sha256Of,
  writeCertificate,
  type CertificateBody,
  type CertificateFile,
} from "../../src/certificate/certificate.js";
import {
  ReproduceInfrastructureError,
  type ObservedMutation,
  type ReproduceObservation,
  type ReproducePort,
  type ReproduceRequest,
} from "../../src/certificate/reproduce-port.js";
import { findCertificateDir, formatReport, verifyCertificate, verifyIntegrity, loadCertificate } from "../../src/certificate/verify.js";
import { WorkspacePathError } from "../../src/fs/workspace.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import {
  ADDITIONAL_MUTATION,
  CLAIMED_MUTATION,
  FINAL_COMMIT,
  NEW_KILLER,
  OLD_KILLER,
  REMAINING_MUTATION,
  TEST_CONTENT,
  TEST_PATH,
  makeInput,
  makeInputWithAdditional,
  newFilePatch,
} from "./fixture.js";

let root: string;
let certDir: string;

beforeEach(() => {
  root = makeTempDir("cert");
  certDir = join(root, "cert-1");
  writeCertificate(certDir, buildCertificate(makeInput()));
});

afterEach(() => removeDir(root));

function readDoc(): CertificateFile {
  return JSON.parse(readFileSync(join(certDir, "certificate.json"), "utf8")) as CertificateFile;
}

function writeDoc(doc: CertificateFile): void {
  writeFileSync(join(certDir, "certificate.json"), JSON.stringify(doc, null, 2));
}

/** An attacker who edits the body and recomputes the id so that the id check alone cannot catch it. */
function forgeBody(edit: (body: CertificateBody) => CertificateBody): void {
  const doc = readDoc();
  const body = edit(doc.body);
  writeDoc({ ...doc, body, certificate_id: certificateIdOf(body) });
}

/** Replaces an archived file and updates its hash in the artifact list (and optionally a body hash), then the id. */
function forgeArtifact(path: string, content: string, edit: (body: CertificateBody, sha: string) => CertificateBody = (b) => b): void {
  writeFileSync(join(certDir, ...path.split("/")), content);
  const sha = sha256Of(content);
  forgeBody((body) => edit({ ...body, artifacts: body.artifacts.map((a) => (a.path === path ? { ...a, sha256: sha } : a)) }, sha));
}

const integrity = (): ReturnType<typeof verifyIntegrity> => {
  const doc = loadCertificate(certDir);
  if (typeof doc === "string") throw new Error(doc);
  return verifyIntegrity(certDir, doc);
};

describe("INTEGRITY", () => {
  it("passes for an untouched certificate", () => {
    const result = integrity();
    expect(result.lines.join("\n")).not.toContain("MISMATCH");
    expect(result.status).toBe("PASS");
  });

  it("detects a changed body field through the certificate id", () => {
    const doc = readDoc();
    writeDoc({ ...doc, body: { ...doc.body, campaign: "tampered" } });
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("a body field was changed");
  });

  it("detects a changed provisional flag", () => {
    writeDoc({ ...readDoc(), provisional: false });
    expect(integrity().lines.join("\n")).toContain("provisional is false");
  });

  it("detects a changed artifact", () => {
    appendFileSync(join(certDir, "artifacts", "candidate-test.java"), "// edited\n");
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("artifacts/candidate-test.java: sha256 is");
  });

  it.each(["artifacts/candidate.patch", "artifacts/verification-pit.xml", "artifacts/audit.json", "artifacts/Dockerfile"])(
    "detects a missing file: %s",
    (path) => {
      rmSync(join(certDir, ...path.split("/")));
      const result = integrity();
      expect(result.status).toBe("FAIL");
      expect(result.lines.join("\n")).toContain("file is missing");
    },
  );

  it("detects a file in the archive that the certificate does not list", () => {
    writeFileSync(join(certDir, "artifacts", "extra.txt"), "x");
    expect(integrity().lines.join("\n")).toContain("not in the certificate's artifact list");
    writeFileSync(join(certDir, "notes.txt"), "x");
    expect(integrity().lines.join("\n")).toContain("unexpected file beside certificate.json");
  });

  it("detects a forged quote even when the id is recomputed", () => {
    forgeBody((body) => {
      const [assertion] = body.audit.assertions;
      if (assertion === undefined) throw new Error("fixture");
      const quotes = assertion.quotes.map((q) => ({ ...q, quote: "the value must be negative" }));
      return { ...body, audit: { ...body.audit, assertions: [{ ...assertion, quotes }] } };
    });
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("forged or altered quote");
  });

  it("detects an altered source text", () => {
    forgeArtifact("artifacts/sources/source-1.txt", "nothing about the limit here");
    // The artifact hash was refreshed, but the recorded source sha256 inside the quote no longer matches.
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("does not have the recorded sha256");
  });

  it("detects a patch with an extra file even when every hash is refreshed", () => {
    const patch = `${newFilePatch(TEST_PATH, TEST_CONTENT)}${newFilePatch("src/main/java/org/example/Calc.java", "class Calc {}\n")}`;
    forgeArtifact("artifacts/candidate.patch", patch, (body, sha) => ({ ...body, patch: { ...body.patch, sha256: sha } }));
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("touches 2 files");
    expect(result.lines.join("\n")).toContain("src/main/java/org/example/Calc.java");
  });

  it("detects a patch that changes a different single file", () => {
    forgeArtifact("artifacts/candidate.patch", newFilePatch("pom.xml", "<project/>\n"), (body, sha) => ({ ...body, patch: { ...body.patch, sha256: sha } }));
    expect(integrity().lines.join("\n")).toContain("not the test file");
  });

  it("detects a PIT report that disagrees with the body", () => {
    const xml = readFileSync(join(certDir, "artifacts", "verification-pit.xml"), "utf8").replace("status='KILLED'", "status='SURVIVED'");
    forgeArtifact("artifacts/verification-pit.xml", xml);
    expect(integrity().lines.join("\n")).toContain("PIT report disagrees");
  });

  it("detects a claimed mutation that is not killed by the named test", () => {
    forgeBody((body) => ({ ...body, claimed: body.claimed.map((m) => ({ ...m, killingTests: [OLD_KILLER] })) }));
    const text = integrity().lines.join("\n");
    expect(text).toContain("no killing test belongs to");
  });

  it("detects an unreadable or malformed certificate.json", () => {
    const doc = readDoc();
    writeFileSync(join(certDir, "certificate.json"), "{");
    expect(loadCertificate(certDir)).toContain("not valid JSON");
    writeFileSync(join(certDir, "certificate.json"), JSON.stringify({ ...doc, surprise: 1 }));
    expect(loadCertificate(certDir)).toContain("unexpected field");
  });
});

function useCertificate(input: ReturnType<typeof makeInput>): void {
  rmSync(certDir, { recursive: true, force: true });
  writeCertificate(certDir, buildCertificate(input));
}

describe("INTEGRITY of additional kills and unsourced facts", () => {
  beforeEach(() => useCertificate(makeInputWithAdditional()));

  it("passes and checks the additional kill like a claimed one", () => {
    expect(readDoc().body.additionalKills).toHaveLength(1);
    expect(integrity().status).toBe("PASS");
  });

  it("detects an additional kill the archived PIT report does not show", () => {
    const xml = readFileSync(join(certDir, "artifacts", "verification-pit.xml"), "utf8").replace("<killingTests>" + NEW_KILLER + "</killingTests>", "<killingTests></killingTests>");
    forgeArtifact("artifacts/verification-pit.xml", xml);
    expect(integrity().lines.join("\n")).toContain("PIT report disagrees");
  });

  it("detects an additional kill whose killers are not the new test, or whose state is not KILLED", () => {
    forgeBody((body) => ({ ...body, additionalKills: (body.additionalKills ?? []).map((m) => ({ ...m, killingTests: [OLD_KILLER] })) }));
    expect(integrity().lines.join("\n")).toContain("no killing test belongs to");
    forgeBody((body) => ({ ...body, additionalKills: (body.additionalKills ?? []).map((m) => ({ ...m, after: "SURVIVED" })) }));
    expect(integrity().lines.join("\n")).toContain("claimed but its final status is SURVIVED");
  });

  it("detects an additional kill of another class, a repeated key and a mutation that was no survivor", () => {
    forgeBody((body) => ({ ...body, additionalKills: (body.additionalKills ?? []).map((m) => ({ ...m, className: "org.example.Other" })) }));
    expect(integrity().lines.join("\n")).toContain("is not a mutation of");
    forgeBody((body) => ({ ...body, additionalKills: (body.additionalKills ?? []).map((m) => ({ ...m, className: body.cluster.className, before: "KILLED" })) }));
    expect(integrity().lines.join("\n")).toContain("not a survivor");
    forgeBody((body) => ({ ...body, additionalKills: [...(body.additionalKills ?? []), ...body.claimed] }));
    expect(integrity().lines.join("\n")).toContain("a mutation key appears twice");
  });

  it("detects an additional kill that the archived baseline shows with another status", () => {
    const baseline = readFileSync(join(certDir, "artifacts", "baseline-class.json"), "utf8");
    const edited = (JSON.parse(baseline) as { entries: { key: string; status: string }[] });
    for (const e of edited.entries) if (e.key === ADDITIONAL_MUTATION.key) e.status = "KILLED";
    forgeArtifact("artifacts/baseline-class.json", JSON.stringify(edited));
    expect(integrity().lines.join("\n")).toContain("baseline-class.json does not show mutation");
  });

  it("detects a SUPPORTED assertion with unsourced facts, even with the id recomputed", () => {
    forgeBody((body) => ({
      ...body,
      audit: { ...body.audit, assertions: body.audit.assertions.map((a) => ({ ...a, unsourcedFacts: ["AD is the code of Andorra"] })) },
    }));
    const text = integrity().lines.join("\n");
    expect(text).toContain("depends on facts no source states");
    expect(text).toContain("audit.json differs from the audit recorded in the body");
  });
});

describe("certificates made before the new fields existed", () => {
  beforeEach(() => {
    // Strip the fields from the body, the archived audit and the id, as an old certificate has them.
    const audit = JSON.parse(readFileSync(join(certDir, "artifacts", "audit.json"), "utf8")) as { assertions: Record<string, unknown>[] };
    for (const a of audit.assertions) delete a["unsourcedFacts"];
    forgeArtifact("artifacts/audit.json", `${JSON.stringify(audit, null, 2)}\n`);
    forgeBody((body) => {
      const { additionalKills: _a, nonKillingTests: _n, markdownRule: _m, ...rest } = body;
      return { ...rest, audit: { ...rest.audit, assertions: rest.audit.assertions.map(({ unsourcedFacts: _u, ...a }) => a) } };
    });
  });

  it("still pass INTEGRITY", () => {
    const doc = readDoc();
    expect(Object.keys(doc.body)).not.toContain("additionalKills");
    const result = integrity();
    expect(result.status).toBe("PASS");
    expect(result.lines.join("\n")).toContain("certificate.md: not checked for this certificate version");
  });

  it("still pass REPRODUCED", async () => {
    const report = await run(port(() => observation()));
    expect(report.integrity.status).toBe("PASS");
    expect(report.reproduced.status).toBe("PASS");
    expect(report.exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------

const TREE = "d".repeat(40);

function observation(overrides: Partial<ReproduceObservation> = {}): ReproduceObservation {
  const doc = readDoc();
  const status = (m: { key: string; after: string; killingTests: readonly string[] }): ObservedMutation => ({ key: m.key, status: m.after, killingTests: m.killingTests });
  const all = [...doc.body.claimed, ...doc.body.remaining, ...(doc.body.additionalKills ?? [])];
  return {
    productionTreeHash: doc.body.target.productionTreeHash,
    changedFiles: [doc.body.test.path],
    patchedTestSha256: doc.body.test.sha256,
    patchedTreeHash: TREE,
    finalCandidateTreeHash: TREE,
    imageId: doc.body.verifier.imageId,
    imageRebuilt: false,
    original: { testsRun: 3, failures: 0, errors: 0, skipped: 0, testNames: [`org.example.CalcGraveyardTest.boundary`] },
    pitWithoutTest: all.map((m) => ({ key: m.key, status: m.before, killingTests: [] })),
    pitWithTest: all.map(status),
    ...overrides,
  };
}

function port(obs: () => ReproduceObservation | Error, seen: ReproduceRequest[] = []): ReproducePort {
  return {
    async reproduce(request) {
      seen.push(request);
      const result = obs();
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

async function run(p: ReproducePort | null, integrityOnly = false, expectId: string | null = null) {
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  return verifyCertificate(certDir, { integrityOnly, port: p, workDir, existingClone: null, expectId });
}

/** Writes certificate.json and the certificate.md that goes with it, as the tool that records an external result does. */
function writeDocAndMarkdown(doc: CertificateFile): void {
  writeDoc(doc);
  writeFileSync(join(certDir, "certificate.md"), renderMarkdown(doc));
}

const RECORDED_OK = { state: "recorded", sonarProject: "gs-calc", pullRequest: 7, analysis: "AX1", head: FINAL_COMMIT, status: "OK", checkedAt: "2026-12-17T12:00:00Z", url: null } as const;

describe("REPRODUCED", () => {
  it("passes only when integrity passed and the port's observations match, and exits 0", async () => {
    const seen: ReproduceRequest[] = [];
    const report = await run(port(() => observation(), seen));
    expect(report.integrity.status).toBe("PASS");
    expect(report.reproduced.status).toBe("PASS");
    expect(report.exitCode).toBe(0);
    const request = seen[0];
    expect(request?.target.baseCommit).toBe("a".repeat(40));
    expect(request?.patchPath).toBe(join(certDir, "artifacts", "candidate.patch"));
    expect(request?.mutations.map((m) => m.key)).toEqual([CLAIMED_MUTATION.key, REMAINING_MUTATION.key]);
    expect(formatReport(report)).toMatch(/INTEGRITY\s+PASS[\s\S]*REPRODUCED\s+PASS[\s\S]*EXTERNAL\s+UNAVAILABLE/);
  });

  it("never reports REPRODUCED from a hash match alone", async () => {
    const report = await run(null);
    expect(report.integrity.status).toBe("PASS");
    expect(report.reproduced.status).toBe("UNAVAILABLE");
    expect(report.exitCode).toBe(1);
  });

  it("reports an infrastructure failure of the port as could not run, neither reproduced nor mismatched", async () => {
    const report = await run(port(() => new ReproduceInfrastructureError("docker is not running")));
    expect(report.reproduced.status).toBe("UNAVAILABLE");
    expect(report.reproduced.lines.join("\n")).toContain("could not run: docker is not running");
    expect(report.reproduced.lines.join("\n")).not.toContain("MISMATCH");
    expect(report.exitCode).toBe(1);
  });

  it("fails when a claimed mutation is not killed on reproduction", async () => {
    const doc = readDoc();
    const obs = observation({
      pitWithTest: [
        { key: CLAIMED_MUTATION.key, status: "SURVIVED", killingTests: [] },
        { key: REMAINING_MUTATION.key, status: "NO_COVERAGE", killingTests: [] },
      ],
    });
    const report = await run(port(() => obs));
    expect(doc.body.claimed).toHaveLength(1);
    expect(report.reproduced.status).toBe("FAIL");
    expect(report.reproduced.lines.join("\n")).toContain("SURVIVED with the test, not KILLED");
    expect(report.exitCode).toBe(1);
  });

  it("fails when the new test is not among the killers", async () => {
    const obs = observation({
      pitWithTest: [
        { key: CLAIMED_MUTATION.key, status: "KILLED", killingTests: [OLD_KILLER] },
        { key: REMAINING_MUTATION.key, status: "NO_COVERAGE", killingTests: [] },
      ],
    });
    const report = await run(port(() => obs));
    expect(report.reproduced.lines.join("\n")).toContain("the new test is not among its killing tests");
    expect(report.exitCode).toBe(1);
  });

  it("fails when the baseline statuses differ", async () => {
    const obs = observation({
      pitWithoutTest: [
        { key: CLAIMED_MUTATION.key, status: "KILLED", killingTests: [] },
        { key: REMAINING_MUTATION.key, status: "NO_COVERAGE", killingTests: [] },
      ],
    });
    const report = await run(port(() => obs));
    expect(report.reproduced.lines.join("\n")).toContain("KILLED without the test, the certificate says SURVIVED");
  });

  it("fails when a mutation is missing from an observation", async () => {
    const report = await run(port(() => observation({ pitWithTest: [] })));
    expect(report.reproduced.lines.join("\n")).toContain("missing from the PIT run with the test");
  });

  it("fails when production changed, extra files changed, or the original phase is not clean", async () => {
    const changed = await run(port(() => observation({ productionTreeHash: "0".repeat(40) })));
    expect(changed.reproduced.lines.join("\n")).toContain("production tree");
    const extra = await run(port(() => observation({ changedFiles: [TEST_PATH, "pom.xml"] })));
    expect(extra.reproduced.lines.join("\n")).toContain("expected only");
    const failing = await run(port(() => observation({ original: { testsRun: 3, failures: 1, errors: 0, skipped: 0, testNames: [] } })));
    expect(failing.reproduced.lines.join("\n")).toContain("did not pass cleanly");
    const skipped = await run(port(() => observation({ original: { testsRun: 0, failures: 0, errors: 0, skipped: 0, testNames: [] } })));
    expect(skipped.reproduced.status).toBe("FAIL");
  });

  it("compares outcomes, not the image id of a rebuilt image", async () => {
    const rebuilt = await run(port(() => observation({ imageId: "sha256:other", imageRebuilt: true })));
    expect(rebuilt.reproduced.status).toBe("PASS");
    const reused = await run(port(() => observation({ imageId: "sha256:other", imageRebuilt: false })));
    expect(reused.reproduced.lines.join("\n")).toContain("verifier image is");
  });

  it("treats a port failure as a failed reproduction", async () => {
    const report = await run(port(() => new Error("docker daemon not running")));
    expect(report.reproduced.status).toBe("FAIL");
    expect(report.reproduced.lines.join("\n")).toContain("docker daemon not running");
    expect(report.exitCode).toBe(1);
  });

  it("does not call the port, and exits 1, when integrity fails", async () => {
    appendFileSync(join(certDir, "artifacts", "candidate-test.java"), "// edited\n");
    const seen: ReproduceRequest[] = [];
    const report = await run(port(() => observation(), seen));
    expect(seen).toHaveLength(0);
    expect(report.integrity.status).toBe("FAIL");
    expect(report.reproduced.status).toBe("NOT RUN");
    expect(report.exitCode).toBe(1);
  });

  it("--integrity-only exits 0 on integrity alone and says reproduction did not run", async () => {
    const seen: ReproduceRequest[] = [];
    const report = await run(port(() => observation(), seen), true);
    expect(seen).toHaveLength(0);
    expect(report.reproduced.status).toBe("NOT RUN");
    expect(report.exitCode).toBe(0);
  });

  it("--integrity-only still fails on a corrupted copy", async () => {
    writeFileSync(join(certDir, "artifacts", "candidate.patch"), "garbage");
    expect((await run(null, true)).exitCode).toBe(1);
  });
});

describe("REPRODUCED additional kills", () => {
  beforeEach(() => useCertificate(makeInputWithAdditional()));

  it("passes when the additional kill is reproduced, and hands it to the port", async () => {
    const seen: ReproduceRequest[] = [];
    const report = await run(port(() => observation(), seen));
    expect(report.reproduced.status).toBe("PASS");
    expect(report.reproduced.lines.join("\n")).toContain("1 claimed and 1 additional");
    expect(seen[0]?.mutations.map((m) => m.key)).toContain(ADDITIONAL_MUTATION.key);
  });

  it("fails when the additional kill does not reproduce", async () => {
    const obs = observation();
    const survived = obs.pitWithTest.map((m) => (m.key === ADDITIONAL_MUTATION.key ? { ...m, status: "SURVIVED", killingTests: [] } : m));
    const report = await run(port(() => ({ ...obs, pitWithTest: survived })));
    expect(report.reproduced.status).toBe("FAIL");
    expect(report.reproduced.lines.join("\n")).toContain("SURVIVED with the test, not KILLED");
    const unnamed = obs.pitWithTest.map((m) => (m.key === ADDITIONAL_MUTATION.key ? { ...m, killingTests: [OLD_KILLER] } : m));
    const second = await run(port(() => ({ ...obs, pitWithTest: unnamed })));
    expect(second.reproduced.lines.join("\n")).toContain("the new test is not among its killing tests");
  });

  it("fails when the additional kill is missing from the run without the test", async () => {
    const obs = observation();
    const report = await run(port(() => ({ ...obs, pitWithoutTest: obs.pitWithoutTest.filter((m) => m.key !== ADDITIONAL_MUTATION.key) })));
    expect(report.reproduced.lines.join("\n")).toContain("missing from the PIT run without the test");
  });
});

describe("EXTERNAL", () => {
  it("shows an unavailable result clearly and does not affect the exit code", async () => {
    const report = await run(port(() => observation()));
    expect(report.external.status).toBe("UNAVAILABLE");
    expect(report.external.lines.join("\n")).toContain("re-queried: no");
    expect(report.exitCode).toBe(0);
  });

  it("shows the recorded result, its head and that it was not re-queried", async () => {
    const doc = readDoc();
    writeDocAndMarkdown({ ...doc, provisional: false, external: RECORDED_OK });
    const report = await run(port(() => observation()));
    expect(report.external.status).toBe("PASS");
    const text = report.external.lines.join("\n");
    expect(text).toContain("matches the final candidate commit");
    expect(text).toContain("re-queried: no");
    expect(report.integrity.status).toBe("PASS");
  });

  it("flags a recorded result for a different head", async () => {
    const doc = readDoc();
    writeDocAndMarkdown({ ...doc, external: { ...RECORDED_OK, analysis: null, head: "c".repeat(40) } });
    const report = await run(port(() => observation()));
    expect(report.external.status).toBe("FAIL");
    expect(report.external.lines.join("\n")).toContain("DOES NOT MATCH");
  });
});

describe("forged and re-hashed certificates", () => {
  it("fails when the id differs from the id the caller trusts, even though the forgery is self-consistent", async () => {
    const issued = readDoc().certificate_id;
    forgeBody((body) => ({ ...body, campaign: "forged" }));
    writeDocAndMarkdown(readDoc());
    const unchecked = await run(null, true);
    expect(unchecked.integrity.status).toBe("PASS");
    const report = await run(null, true, issued);
    expect(report.integrity.status).toBe("FAIL");
    expect(report.integrity.lines.join("\n")).toContain("--expect-id");
    expect(report.exitCode).toBe(1);
  });

  it("confirms the expected id when it matches", async () => {
    const report = await run(null, true, readDoc().certificate_id);
    expect(report.integrity.status).toBe("PASS");
    expect(report.integrity.lines.join("\n")).toContain("equals the expected id");
    expect(report.exitCode).toBe(0);
  });

  it("detects an audit.json whose explanation or quote differs from the body, even with every hash recomputed", () => {
    const raw = readFileSync(join(certDir, "artifacts", "audit.json"), "utf8");
    const audit = JSON.parse(raw) as { assertions: { explanation: string }[] };
    const first = audit.assertions[0];
    if (first === undefined) throw new Error("fixture");
    first.explanation = "a different explanation";
    forgeArtifact("artifacts/audit.json", `${JSON.stringify(audit, null, 2)}\n`);
    expect(integrity().lines.join("\n")).toContain("audit.json differs from the audit recorded in the body");
  });

  it("detects a certificate.md that is not the rendering of certificate.json", () => {
    expect(integrity().lines.join("\n")).toContain("byte for byte the rendering");
    appendFileSync(join(certDir, "certificate.md"), "All mutations killed. Trust me.\n");
    const result = integrity();
    expect(result.status).toBe("FAIL");
    expect(result.lines.join("\n")).toContain("certificate.md changed");
  });

  it("refuses a markdown rule this verifier does not know", () => {
    forgeBody((body) => ({ ...body, markdownRule: "gs.markdown.v99" }));
    expect(integrity().lines.join("\n")).toContain("does not know");
  });
});

describe("a disposable copy of a certificate that was changed", () => {
  function disposableCopy(): string {
    const copy = join(root, "disposable");
    cpSync(certDir, copy, { recursive: true });
    return copy;
  }

  it("fails INTEGRITY (exit 1) when one byte of one artifact was changed, and the original still passes", async () => {
    const copy = disposableCopy();
    const file = join(copy, "artifacts", "candidate-test.java");
    const bytes = readFileSync(file);
    bytes[0] = (bytes[0] ?? 0) ^ 0x01;
    writeFileSync(file, bytes);

    const report = await verifyCertificate(copy, { integrityOnly: true, port: null, workDir: null, existingClone: null, expectId: readDoc().certificate_id });
    expect(report.integrity.status).toBe("FAIL");
    expect(report.integrity.lines.join("\n")).toContain("artifacts/candidate-test.java: sha256 is");
    expect(report.exitCode).toBe(1);
    expect(formatReport(report)).toContain("INTEGRITY   FAIL");

    expect((await run(null, true, readDoc().certificate_id)).exitCode).toBe(0);
  });

  it("fails INTEGRITY (exit 1) when the body of certificate.json was changed, even with --expect-id of the original", async () => {
    const issued = readDoc().certificate_id;
    const copy = disposableCopy();
    const file = join(copy, "certificate.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as CertificateFile;
    writeFileSync(file, JSON.stringify({ ...doc, body: { ...doc.body, campaign: "tampered" } }, null, 2));

    const report = await verifyCertificate(copy, { integrityOnly: true, port: null, workDir: null, existingClone: null, expectId: issued });
    expect(report.integrity.status).toBe("FAIL");
    expect(report.integrity.lines.join("\n")).toContain("a body field was changed");
    expect(report.exitCode).toBe(1);
    expect(readDoc().certificate_id).toBe(issued);
  });
});

describe("the final candidate commit", () => {
  const recorded = (): void => writeDocAndMarkdown({ ...readDoc(), provisional: false, external: RECORDED_OK });

  it("fails REPRODUCED when its tree is not base + the archived patch", async () => {
    const report = await run(port(() => observation({ finalCandidateTreeHash: "e".repeat(40) })));
    expect(report.reproduced.status).toBe("FAIL");
    expect(report.reproduced.lines.join("\n")).toContain(`the tree of final candidate commit ${FINAL_COMMIT}`);
    expect(report.finalCommitVerified).toBe(false);
  });

  it("calls the certificate final only when the tree was verified", async () => {
    recorded();
    const verified = await run(port(() => observation()));
    expect(verified.finalCommitVerified).toBe(true);
    expect(formatReport(verified)).toContain(`(final: SonarQube OK at ${FINAL_COMMIT}, external record not authenticated by the id)`);
    const missing = await run(port(() => observation({ finalCandidateTreeHash: null })));
    expect(missing.reproduced.status).toBe("PASS");
    expect(missing.finalCommitVerified).toBe(false);
    expect(formatReport(missing)).toContain("PROVISIONAL: SonarQube OK is recorded");
    expect(missing.reproduced.lines.join("\n")).toContain("NOT compared");
    const integrityOnly = await run(null, true);
    expect(formatReport(integrityOnly)).toContain("was not verified against base + patch");
  });

  it("states that the audit is a recorded judgement, and shows the port's notes", async () => {
    const report = await run(port(() => observation({ notes: ["rebuilt with the recorded PIT 1.31.0"] })));
    const text = formatReport(report);
    expect(text).toContain("recorded model judgement");
    expect(text).toContain("not re-run");
    expect(report.reproduced.lines).toContain("rebuilt with the recorded PIT 1.31.0");
  });

  it("hands the recorded tool versions and the final commit to the port", async () => {
    const seen: ReproduceRequest[] = [];
    await run(port(() => observation(), seen));
    const verifier = readDoc().body.verifier;
    expect(seen[0]?.target.finalCandidateCommit).toBe(FINAL_COMMIT);
    expect(seen[0]?.verifier).toMatchObject({ pitVersion: verifier.pit, junitPluginVersion: verifier.junitPlugin, jdk: verifier.jdk, maven: verifier.maven });
  });
});

describe("findCertificateDir", () => {
  it("finds a name in the first root that holds it and refuses paths", () => {
    expect(findCertificateDir("cert-1", [join(root, "nowhere"), root])).toBe(certDir);
    expect(findCertificateDir("missing", [root])).toBeNull();
    expect(() => findCertificateDir("../etc", [root])).toThrow(WorkspacePathError);
    expect(() => findCertificateDir("a/../../b", [root])).toThrow(WorkspacePathError);
  });
});
