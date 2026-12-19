/**
 * Copies one certificate of a finished campaign state into the repository's certificates/ folder, so it can be
 * published and replayed from a fresh checkout. Refuses to overwrite, re-hashes the copy, and refuses (removing the
 * partial copy) when anything differs or when a file holds an absolute home path or a credential-like string.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { compareCodeUnits } from "../../src/compare.js";
import { CERTIFICATE_FILE, certificateIdOf } from "../../src/certificate/certificate.js";
import { loadCertificate, verifyIntegrity } from "../../src/certificate/verify.js";
import { resolveInWorkspace } from "../../src/fs/workspace.js";
import { credentialRulesIn, homePathRulesIn } from "./leaks.js";

export class ExportError extends Error {
  override readonly name = "ExportError";
}

const SHA256 = /^[0-9a-f]{64}$/;
export const CERTIFICATES_FOLDER = "certificates";

export interface ExportInput {
  /** The work root; `state` is a name inside it. */
  readonly workRoot: string;
  readonly state: string;
  /** The full certificate_id (64 hexadecimal characters). */
  readonly certificateId: string;
  /** The repository root; `to` is a name inside it. */
  readonly repoRoot: string;
  /** Repository-relative directory, under certificates/, for example certificates/camp-1/wi_x. */
  readonly to: string;
}

export interface ExportResult {
  readonly sourceDir: string;
  readonly destinationDir: string;
  /** The name `verify-certificate` takes: the destination below certificates/. */
  readonly certificateName: string;
  readonly files: number;
  readonly replayCommand: string;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Every file below `dir`, as "/"-separated paths relative to it. Links and other special entries are refused. */
export function listFiles(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const info = lstatSync(join(dir, path));
    if (info.isDirectory()) found.push(...listFiles(dir, path));
    else if (info.isFile()) found.push(path);
    else throw new ExportError(`${path}: not a plain file or directory; links are never copied.`);
  }
  return found.sort(compareCodeUnits);
}

/** The directory below `<state>/certificates` whose certificate.json carries `certificateId`. */
export function findCertificateById(stateDir: string, certificateId: string): string {
  const root = join(stateDir, CERTIFICATES_FOLDER);
  if (!existsSync(root)) throw new ExportError(`The state has no ${CERTIFICATES_FOLDER}/ folder.`);
  const matches: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, CERTIFICATE_FILE);
    if (!existsSync(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null && (parsed as Record<string, unknown>)["certificate_id"] === certificateId) matches.push(join(root, entry.name));
    } catch {
      // An unreadable certificate.json is not the one asked for.
    }
  }
  if (matches.length === 0) throw new ExportError(`No certificate with id ${certificateId} in ${CERTIFICATES_FOLDER}/*/${CERTIFICATE_FILE} of the state.`);
  if (matches.length > 1) throw new ExportError(`More than one certificate directory holds id ${certificateId}; refusing to choose.`);
  return matches[0] as string;
}

/** The problems with the files of `dir`: a changed hash, an absolute home path, a credential-like string. */
function leakProblems(dir: string): string[] {
  const problems: string[] = [];
  for (const path of listFiles(dir)) {
    const text = readFileSync(join(dir, ...path.split("/"))).toString("latin1");
    for (const rule of homePathRulesIn(text)) problems.push(`${path}: contains an absolute home path (${rule})`);
    for (const rule of credentialRulesIn(text)) problems.push(`${path}: contains a credential-like string (${rule})`);
  }
  return problems;
}

/** Re-hashes the copy against the id that was asked for and against the source files. Returns the problems found. */
function copyProblems(sourceDir: string, destinationDir: string, certificateId: string): string[] {
  const problems: string[] = [];
  const sourceFiles = listFiles(sourceDir);
  const copiedFiles = listFiles(destinationDir);
  if (sourceFiles.join("\n") !== copiedFiles.join("\n")) problems.push("the copy holds a different set of files than the source");
  for (const path of sourceFiles) {
    const to = join(destinationDir, ...path.split("/"));
    if (existsSync(to) && sha256File(join(sourceDir, ...path.split("/"))) !== sha256File(to)) problems.push(`${path}: the copy differs from the source`);
  }
  const doc = loadCertificate(destinationDir);
  if (typeof doc === "string") return [...problems, `certificate.json cannot be used: ${doc}`];
  if (doc.certificate_id !== certificateId) problems.push(`certificate_id is ${doc.certificate_id}, not the requested ${certificateId}`);
  const recomputed = certificateIdOf(doc.body);
  if (recomputed !== doc.certificate_id) problems.push(`certificate_id ${doc.certificate_id} is not sha256(JCS(body)) (${recomputed})`);
  const integrity = verifyIntegrity(destinationDir, doc);
  if (integrity.status !== "PASS") problems.push(...integrity.lines);
  return problems;
}

/** The repository-relative destination as a name below certificates/ (at least one segment). */
function destinationName(to: string): string {
  const segments = to.split("/");
  if (segments[0] !== CERTIFICATES_FOLDER || segments.length < 2) {
    throw new ExportError(`--to must be a directory under ${CERTIFICATES_FOLDER}/, for example ${CERTIFICATES_FOLDER}/<campaign>/<certificate>.`);
  }
  return segments.slice(1).join("/");
}

/**
 * Copies the certificate. On any refusal after the copy was started, the partial copy (and the folders this call created
 * for it) is removed; nothing that existed before is touched.
 */
export function exportCertificate(input: ExportInput): ExportResult {
  if (!SHA256.test(input.certificateId)) throw new ExportError("--certificate must be the full id: 64 lowercase hexadecimal characters.");
  const name = destinationName(input.to);
  const stateDir = resolveInWorkspace(input.workRoot, input.state);
  if (!existsSync(stateDir)) throw new ExportError(`The state ${input.state} does not exist in the work root.`);
  const sourceDir = findCertificateById(stateDir, input.certificateId);
  const destinationDir = resolveInWorkspace(input.repoRoot, input.to);
  if (existsSync(destinationDir)) throw new ExportError(`${input.to} already exists; an export never overwrites anything.`);
  const files = listFiles(sourceDir);

  const created = mkdirSync(destinationDir, { recursive: true });
  try {
    for (const path of files) {
      const to = join(destinationDir, ...path.split("/"));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(sourceDir, ...path.split("/")), to);
    }
    const problems = [...copyProblems(sourceDir, destinationDir, input.certificateId), ...leakProblems(destinationDir)];
    if (problems.length > 0) {
      throw new ExportError(`Refusing to export ${input.certificateId}; the partial copy was removed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    }
  } catch (error) {
    // `created` is the first directory this call made, so it holds nothing that existed before.
    rmSync(created ?? destinationDir, { recursive: true, force: true });
    throw error;
  }
  return {
    sourceDir,
    destinationDir,
    certificateName: name,
    files: files.length,
    replayCommand: `npx tsx scripts/verify-certificate.ts ${name} --expect-id ${input.certificateId}`,
  };
}

/** For messages: a destination relative to the repository root, "/"-separated. */
export function repoRelative(repoRoot: string, path: string): string {
  return relative(repoRoot, path).split("\\").join("/");
}
