import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCertificate, writeCertificate, type BuiltCertificate } from "../../src/certificate/certificate.js";
import { loadCertificate, verifyIntegrity } from "../../src/certificate/verify.js";
import { WorkspacePathError } from "../../src/fs/workspace.js";
import { ExportError, exportCertificate, listFiles } from "../../scripts/lib/certificate-export.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { makeInput } from "../certificate/fixture.js";

let root: string;
let workRoot: string;
let repoRoot: string;

beforeEach(() => {
  root = makeTempDir("export");
  workRoot = join(root, "work");
  repoRoot = join(root, "repo");
  mkdirSync(join(repoRoot, "certificates"), { recursive: true });
});
afterEach(() => removeDir(root));

function sourceCertificate(built: BuiltCertificate, dir = "wi_1"): string {
  const certDir = join(workRoot, "state", "certificates", dir);
  writeCertificate(certDir, built);
  return certDir;
}

function exportIt(id: string, to = "certificates/camp-1/wi_1") {
  return exportCertificate({ workRoot, state: "state", certificateId: id, repoRoot, to });
}

function treeSnapshot(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => {
    const path = prefix === "" ? e.name : `${prefix}/${e.name}`;
    return e.isDirectory() ? treeSnapshot(dir, path) : [`${path}:${createHash("sha256").update(readFileSync(join(dir, path))).digest("hex")}`];
  });
}

describe("exportCertificate", () => {
  it("copies the certificate found by its full id, re-hashes it and prints a replay command", () => {
    const built = buildCertificate(makeInput());
    const source = sourceCertificate(built);
    sourceCertificate(buildCertificate(makeInput({ item: "wi_2" })), "wi_2");
    const before = treeSnapshot(source);

    const result = exportIt(built.certificateId);

    expect(result.destinationDir).toBe(join(repoRoot, "certificates", "camp-1", "wi_1"));
    expect(result.certificateName).toBe("camp-1/wi_1");
    expect(result.replayCommand).toBe(`npx tsx scripts/verify-certificate.ts camp-1/wi_1 --expect-id ${built.certificateId}`);
    expect(treeSnapshot(result.destinationDir)).toEqual(before);
    expect(result.files).toBe(before.length);
    const doc = loadCertificate(result.destinationDir);
    if (typeof doc === "string") throw new Error(doc);
    expect(doc.certificate_id).toBe(built.certificateId);
    expect(verifyIntegrity(result.destinationDir, doc).status).toBe("PASS");
    expect(treeSnapshot(source)).toEqual(before);
  });

  it("lists files in code-unit order, and exports a byte-identical tree on every run", () => {
    const dir = join(root, "order");
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (const name of ["a2", "a", "B", "a10", "sub/z", "sub/Y"]) writeFileSync(join(dir, ...name.split("/")), name);
    // "B" (0x42) before "a" (0x61), "a10" before "a2", and "sub/Y" before "sub/z": code-unit order, not locale order.
    expect(listFiles(dir)).toEqual(["B", "a", "a10", "a2", "sub/Y", "sub/z"]);

    const built = buildCertificate(makeInput());
    sourceCertificate(built);
    const one = exportIt(built.certificateId, "certificates/camp-1/one");
    const two = exportIt(built.certificateId, "certificates/camp-1/two");
    expect(treeSnapshot(two.destinationDir)).toEqual(treeSnapshot(one.destinationDir));
  });

  it("refuses to overwrite and leaves the existing destination alone", () => {
    const built = buildCertificate(makeInput());
    sourceCertificate(built);
    const destination = join(repoRoot, "certificates", "camp-1", "wi_1");
    mkdirSync(destination, { recursive: true });
    appendFileSync(join(destination, "keep.txt"), "mine");
    expect(() => exportIt(built.certificateId)).toThrow(/already exists/);
    expect(treeSnapshot(destination)).toHaveLength(1);
    expect(readFileSync(join(destination, "keep.txt"), "utf8")).toBe("mine");
  });

  it("refuses an unknown or malformed id and a destination outside certificates/", () => {
    const built = buildCertificate(makeInput());
    sourceCertificate(built);
    expect(() => exportIt("0".repeat(64))).toThrow(/No certificate with id/);
    expect(() => exportIt(built.certificateId.slice(0, 12))).toThrow(/full id/);
    expect(() => exportIt(built.certificateId, "docs/x")).toThrow(ExportError);
    expect(() => exportIt(built.certificateId, "certificates")).toThrow(ExportError);
    expect(() => exportIt(built.certificateId, "certificates/../evil")).toThrow(WorkspacePathError);
    expect(existsSync(join(repoRoot, "docs"))).toBe(false);
  });

  it("refuses a certificate whose artifact was changed, and removes the partial copy and the folders it made", () => {
    const built = buildCertificate(makeInput());
    const source = sourceCertificate(built);
    appendFileSync(join(source, "artifacts", "candidate-test.java"), "// edited\n");
    expect(() => exportIt(built.certificateId)).toThrow(/sha256 is/);
    expect(existsSync(join(repoRoot, "certificates", "camp-1"))).toBe(false);
    expect(readdirSync(join(repoRoot, "certificates"))).toEqual([]);
  });

  it("refuses a certificate whose certificate.json body was changed", () => {
    const built = buildCertificate(makeInput());
    const source = sourceCertificate(built);
    const file = join(source, "certificate.json");
    const text = readFileSync(file, "utf8").replace('"campaign": "camp-1"', '"campaign": "camp-9"');
    expect(text).not.toBe(readFileSync(file, "utf8"));
    writeFileSync(file, text);
    expect(() => exportIt(built.certificateId)).toThrow(/body field was changed|not sha256\(JCS\(body\)\)/);
    expect(existsSync(join(repoRoot, "certificates", "camp-1"))).toBe(false);
  });

  it("refuses a file with an absolute home path, even though every hash matches", () => {
    const built = buildCertificate(makeInput({ dockerfile: "FROM scratch\n# built in /home/alice/build\n" }));
    sourceCertificate(built);
    expect(() => exportIt(built.certificateId)).toThrow(/absolute home path/);
    expect(existsSync(join(repoRoot, "certificates", "camp-1"))).toBe(false);
  });

  it("refuses a file with a credential-like string", () => {
    const built = buildCertificate(makeInput({ jobScript: `#!/bin/sh\necho Bearer ${"ab12".repeat(8)}\n` }));
    sourceCertificate(built);
    expect(() => exportIt(built.certificateId)).toThrow(/credential-like/);
    expect(existsSync(join(repoRoot, "certificates", "camp-1"))).toBe(false);
  });
});
