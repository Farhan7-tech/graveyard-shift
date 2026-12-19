import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCertificate, certificateIdOf, parseCertificate, writeCertificate, type CertificateFile } from "../../src/certificate/certificate.js";
import { ExternalRecordError, recordedExternal, writeExternalBlock } from "../../src/certificate/external.js";
import { loadCertificate, verifyIntegrity } from "../../src/certificate/verify.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { FINAL_COMMIT, makeInput } from "../certificate/fixture.js";

let root: string;
let dir: string;

beforeEach(() => {
  root = makeTempDir("external");
  dir = join(root, "cert");
  writeCertificate(dir, buildCertificate(makeInput()));
});
afterEach(() => removeDir(root));

function read(): CertificateFile {
  const parsed = parseCertificate(JSON.parse(readFileSync(join(dir, "certificate.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

const result = (over: Partial<Parameters<typeof recordedExternal>[0]> = {}) =>
  recordedExternal({ sonarProject: "proj", pullRequest: 5, analysisDate: "2026-01-02T03:04:05+0000", head: FINAL_COMMIT, status: "OK", checkedAt: "2026-01-02T03:05:00.000Z", url: "https://sonar.example/p", ...over });

describe("writeExternalBlock", () => {
  it("records the passing gate and keeps the body and the certificate id", () => {
    const before = read();
    expect(before.provisional).toBe(true);
    expect(before.external.state).toBe("unavailable");
    writeExternalBlock(dir, result());
    const after = read();
    expect(after.certificate_id).toBe(before.certificate_id);
    expect(after.body).toEqual(before.body);
    expect(certificateIdOf(after.body)).toBe(before.certificate_id);
    expect(after.external).toEqual({
      state: "recorded",
      sonarProject: "proj",
      pullRequest: 5,
      analysis: "2026-01-02T03:04:05+0000",
      head: FINAL_COMMIT,
      status: "OK",
      checkedAt: "2026-01-02T03:05:00.000Z",
      url: "https://sonar.example/p",
    });
    expect(after.provisional).toBe(false);
    expect(readFileSync(join(dir, "certificate.md"), "utf8")).toContain("proj");
  });

  it("keeps INTEGRITY passing, certificate.md rule included, after the external block is written", () => {
    const verify = (): ReturnType<typeof verifyIntegrity> => {
      const doc = loadCertificate(dir);
      if (typeof doc === "string") throw new Error(doc);
      return verifyIntegrity(dir, doc);
    };
    const before = verify();
    expect(before.status).toBe("PASS");
    expect(before.lines.join("\n")).toContain("byte for byte the rendering");
    const markdownBefore = readFileSync(join(dir, "certificate.md"), "utf8");

    writeExternalBlock(dir, result());
    const after = verify();
    expect(after.lines.join("\n")).not.toContain("MISMATCH");
    expect(after.status).toBe("PASS");
    expect(after.lines.join("\n")).toContain("byte for byte the rendering");
    // The rendered external state changed in the same update as certificate.json.
    expect(readFileSync(join(dir, "certificate.md"), "utf8")).not.toBe(markdownBefore);

    // A second record (another head, a failed gate) keeps the pair consistent too.
    writeExternalBlock(dir, result({ status: "ERROR" }));
    expect(verify().status).toBe("PASS");
  });

  it("stays provisional when SonarQube analysed another commit or the gate failed", () => {
    writeExternalBlock(dir, result({ head: "c".repeat(40) }));
    expect(read().provisional).toBe(true);
    writeExternalBlock(dir, result({ status: "ERROR" }));
    expect(read().provisional).toBe(true);
    expect(read().certificate_id).toBe(certificateIdOf(read().body));
  });

  it("refuses a certificate whose body no longer matches its id", () => {
    const tampered = JSON.parse(readFileSync(join(dir, "certificate.json"), "utf8")) as { body: { campaign: string } };
    tampered.body.campaign = "other";
    writeFileSync(join(dir, "certificate.json"), JSON.stringify(tampered));
    expect(() => writeExternalBlock(dir, result())).toThrow(ExternalRecordError);
  });

  it("refuses a directory that holds no readable certificate", () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    writeFileSync(join(empty, "certificate.json"), "{}");
    expect(() => writeExternalBlock(empty, result())).toThrow(ExternalRecordError);
  });
});
