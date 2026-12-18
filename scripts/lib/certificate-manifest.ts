/**
 * A read-only manifest of the certificates of a finished campaign state: one entry per directory below
 * <state>/certificates, sorted by directory name. Nothing in the state is written.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CERTIFICATE_FILE, type CertificateFile } from "../../src/certificate/certificate.js";
import { loadCertificate } from "../../src/certificate/verify.js";
import { compareCodeUnits } from "../../src/compare.js";
import { readJsonl } from "../../src/log/jsonl.js";
import { LOG_FILE } from "../../src/workflow/coordinator.js";

export interface ManifestExternal {
  /** "recorded" or "unavailable". */
  readonly state: string;
  /** SonarQube quality gate status ("OK", "ERROR", ...), or null when there is no recorded result. */
  readonly status: string | null;
  readonly head: string | null;
  readonly pullRequest: number | null;
}

export interface ManifestEntry {
  /** Directory name below <state>/certificates. */
  readonly dir: string;
  readonly certificate_id: string | null;
  readonly provisional: boolean | null;
  readonly clusterClass: string | null;
  readonly clusterMethod: string | null;
  readonly finalCandidateCommit: string | null;
  readonly claimedKillKeys: readonly string[];
  readonly additionalKillKeys: readonly string[];
  readonly artifactCount: number;
  /** Total size of the listed artifacts that exist on disk. */
  readonly artifactBytes: number;
  /** sha256 of the certificate.json file as stored; null when there is none. */
  readonly certificateJsonSha256: string | null;
  /** Full id of the certificate this one replaced, from a certificate.reissued event of run.jsonl; null when none. */
  readonly supersedes: string | null;
  readonly external: ManifestExternal | null;
  /** Why the entry is incomplete (no or unreadable certificate.json); absent for a normal entry. */
  readonly problem?: string;
}

/** certificate id -> the id it superseded, from the `certificate.reissued` events (the last event for an id wins). */
export function readSupersedes(stateDir: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const record of readJsonl(join(stateDir, LOG_FILE)).records) {
    if (record.event !== "certificate.reissued") continue;
    const id: unknown = record["id"];
    const supersedes: unknown = record["supersedes"];
    if (typeof id === "string" && typeof supersedes === "string") map.set(id, supersedes);
  }
  return map;
}

function externalOf(doc: CertificateFile): ManifestExternal {
  const external = doc.external;
  if (external.state === "recorded") return { state: "recorded", status: external.status, head: external.head, pullRequest: external.pullRequest };
  return { state: external.state, status: null, head: null, pullRequest: null };
}

function artifactBytes(certDir: string, doc: CertificateFile): number {
  let total = 0;
  for (const artifact of doc.body.artifacts) {
    const info = lstatSync(join(certDir, ...artifact.path.split("/")), { throwIfNoEntry: false });
    if (info?.isFile() === true) total += info.size;
  }
  return total;
}

const EMPTY = { certificate_id: null, provisional: null, clusterClass: null, clusterMethod: null, finalCandidateCommit: null, claimedKillKeys: [], additionalKillKeys: [], artifactCount: 0, artifactBytes: 0, supersedes: null, external: null } as const;

function entryOf(stateDir: string, dir: string, supersedes: ReadonlyMap<string, string>): ManifestEntry {
  const certDir = join(stateDir, "certificates", dir);
  const file = join(certDir, CERTIFICATE_FILE);
  if (!existsSync(file)) return { dir, ...EMPTY, certificateJsonSha256: null, problem: `no ${CERTIFICATE_FILE}` };
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  const doc = loadCertificate(certDir);
  if (typeof doc === "string") return { dir, ...EMPTY, certificateJsonSha256: sha, problem: doc };
  return {
    dir,
    certificate_id: doc.certificate_id,
    provisional: doc.provisional,
    clusterClass: doc.body.cluster.className,
    clusterMethod: doc.body.cluster.method,
    finalCandidateCommit: doc.body.target.finalCandidateCommit,
    claimedKillKeys: doc.body.claimed.map((m) => m.key),
    additionalKillKeys: (doc.body.additionalKills ?? []).map((m) => m.key),
    artifactCount: doc.body.artifacts.length,
    artifactBytes: artifactBytes(certDir, doc),
    certificateJsonSha256: sha,
    supersedes: supersedes.get(doc.certificate_id) ?? null,
    external: externalOf(doc),
  };
}

/** The manifest of the state directory `stateDir`, sorted by directory name. */
export function certificateManifest(stateDir: string): ManifestEntry[] {
  const root = join(stateDir, "certificates");
  if (!existsSync(root)) return [];
  const supersedes = readSupersedes(stateDir);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits)
    .map((dir) => entryOf(stateDir, dir, supersedes));
}
