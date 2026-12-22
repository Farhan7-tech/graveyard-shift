/**
 * Certificates of a state directory and the "Featured case": everything shown comes from the certificate's own
 * files (certificate.json and its archive), never from text written for a particular case.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_PATHS, CERTIFICATE_FILE, parseCertificate, type CertificateAssertion, type CertificateFile, type CertificateMutation } from "../certificate/certificate.js";
import { compareCodeUnits } from "../compare.js";
import { isRecord } from "../json.js";
import { parseMutationsXml } from "../pit/parse.js";

export const CERTIFICATES_DIR = "certificates";

export class GazetteError extends Error {
  override readonly name = "GazetteError";
}

export interface StateCertificate {
  /** The work item the certificate is for (certificate.json's body.item), never the directory name: a reissued certificate has its own directory. */
  readonly itemId: string;
  /** Name of the certificate's directory under certificates/. */
  readonly dirName: string;
  /** Path relative to the state directory, with "/" separators. */
  readonly relPath: string;
  readonly file: CertificateFile;
}

/** A certificate with its place in the supersession chain. */
export interface CertificateStatus {
  readonly cert: StateCertificate;
  /** final / provisional come from certificate.json; superseded from the chain. */
  readonly state: "final" | "provisional" | "superseded";
  /** certificate.json's own flag, kept for a superseded certificate too. */
  readonly provisional: boolean;
  /** Full id of the certificate that replaced this one; null when this one is current or the summary does not name the successor. */
  readonly supersededBy: string | null;
}

/** Every certificate of the state resolved by full certificate id. */
export interface CertificateIndex {
  readonly entries: readonly CertificateStatus[];
  readonly byId: ReadonlyMap<string, CertificateStatus>;
  /** The current (not superseded) certificate of each item. */
  readonly currentByItem: ReadonlyMap<string, CertificateStatus>;
}

export interface StateCertificates {
  readonly certificates: readonly StateCertificate[];
  /** One line per certificate directory that could not be read. */
  readonly problems: readonly string[];
}

function readOne(stateDir: string, name: string): StateCertificate | string {
  const path = join(stateDir, CERTIFICATES_DIR, name, CERTIFICATE_FILE);
  if (!existsSync(path)) return `${name}: no ${CERTIFICATE_FILE} (unfinished certificate)`;
  try {
    const parsed = parseCertificate(JSON.parse(readFileSync(path, "utf8")));
    return parsed.ok ? { itemId: parsed.value.body.item, dirName: name, relPath: `${CERTIFICATES_DIR}/${name}`, file: parsed.value } : `${name}: ${parsed.error}`;
  } catch (error) {
    return `${name}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Every certificate under `<stateDir>/certificates/`, sorted by item id. */
export function readStateCertificates(stateDir: string): StateCertificates {
  const root = join(stateDir, CERTIFICATES_DIR);
  if (!existsSync(root)) return { certificates: [], problems: [] };
  const names = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const certificates: StateCertificate[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const one = readOne(stateDir, name);
    if (typeof one === "string") problems.push(one);
    else certificates.push(one);
  }
  return { certificates, problems };
}

/**
 * Finds the certificate named by `--feature`: a full certificate id, a certificate directory name, an item id (its
 * current certificate) or an id prefix (6 or more characters).
 */
export function findCertificate(certificates: readonly StateCertificate[], index: CertificateIndex, wanted: string): StateCertificate {
  const exact = certificates.filter((c) => c.file.certificate_id === wanted || c.dirName === wanted);
  const current = index.currentByItem.get(wanted)?.cert;
  const byPrefix = (): StateCertificate[] => certificates.filter((c) => wanted.length >= 6 && c.file.certificate_id.startsWith(wanted));
  const matches = exact.length > 0 ? exact : current !== undefined ? [current] : byPrefix();
  const [only, ...more] = matches;
  if (only === undefined) throw new GazetteError(`No certificate in this state matches --feature ${JSON.stringify(wanted)}.`);
  if (more.length > 0) throw new GazetteError(`--feature ${JSON.stringify(wanted)} matches ${matches.length} certificates; give more characters.`);
  return only;
}

/** The featured certificate: the named one, else the public ISIN example if final, else the current certificate of the first accepted test (campaign order), else none. */
export function chooseFeatured(certificates: readonly StateCertificate[], index: CertificateIndex, acceptedItemIds: readonly string[], wanted: string | undefined): StateCertificate | null {
  if (wanted !== undefined) return findCertificate(certificates, index, wanted);
  for (const itemId of acceptedItemIds) {
    const entry = index.currentByItem.get(itemId);
    if (entry?.state === "final" && entry.cert.file.body.cluster.className === "org.apache.commons.validator.routines.ISINValidator") return entry.cert;
  }
  for (const itemId of acceptedItemIds) {
    const found = index.currentByItem.get(itemId)?.cert;
    if (found !== undefined) return found;
  }
  return null;
}

export interface StatusCount {
  readonly status: string;
  readonly before: number;
  readonly after: number;
}

/** The class's statuses before and after, or the reason they could not be read. */
export type ClassStatuses = { readonly ok: true; readonly rows: readonly StatusCount[]; readonly mutationsCompared: number } | { readonly ok: false; readonly problem: string };

export interface FeaturedCase {
  readonly certificate: StateCertificate;
  readonly className: string;
  readonly method: string;
  /** The claimed mutations (the cluster's, newly killed by the test). */
  readonly mutations: readonly CertificateMutation[];
  /** Other survivors of the class the same test also kills; kept apart from the claimed ones. */
  readonly additional: readonly CertificateMutation[];
  readonly statuses: ClassStatuses;
  /** The new test's methods that kill the claimed mutations. */
  readonly killingTests: readonly string[];
  /** The new test's methods that kill the additional mutations. */
  readonly additionalKillingTests: readonly string[];
  readonly assertions: readonly CertificateAssertion[];
}

function archiveText(cert: StateCertificate, stateDir: string, archivePath: string): string | null {
  const path = join(stateDir, ...cert.relPath.split("/"), ...archivePath.split("/"));
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function baselineStatuses(json: string): Map<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed) || !Array.isArray(parsed["entries"])) return null;
    const map = new Map<string, string>();
    for (const entry of parsed["entries"] as unknown[]) {
      if (isRecord(entry) && typeof entry["key"] === "string" && typeof entry["status"] === "string") map.set(entry["key"], entry["status"]);
    }
    return map;
  } catch {
    return null;
  }
}

function tally(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): StatusCount[] {
  const counts = new Map<string, { before: number; after: number }>();
  const bump = (status: string, field: "before" | "after"): void => {
    const row = counts.get(status) ?? { before: 0, after: 0 };
    row[field] += 1;
    counts.set(status, row);
  };
  for (const [key, status] of before) {
    bump(status, "before");
    bump(after.get(key) ?? "NOT IN THE REPORT", "after");
  }
  return [...counts.entries()].map(([status, c]) => ({ status, ...c })).sort((a, b) => a.status.localeCompare(b.status));
}

/** Before and after statuses of the class's baseline entries, from the certificate's archived files. */
export function classStatuses(cert: StateCertificate, stateDir: string): ClassStatuses {
  const baselineJson = archiveText(cert, stateDir, ARTIFACT_PATHS.baseline);
  const pitXml = archiveText(cert, stateDir, ARTIFACT_PATHS.pitXml);
  if (baselineJson === null) return { ok: false, problem: `${ARTIFACT_PATHS.baseline} is missing from the certificate archive` };
  if (pitXml === null) return { ok: false, problem: `${ARTIFACT_PATHS.pitXml} is missing from the certificate archive` };
  const before = baselineStatuses(baselineJson);
  if (before === null) return { ok: false, problem: `${ARTIFACT_PATHS.baseline} cannot be read` };
  try {
    const after = new Map(parseMutationsXml(pitXml).mutations.map((m) => [m.key, m.status as string]));
    return { ok: true, rows: tally(before, after), mutationsCompared: before.size };
  } catch (error) {
    return { ok: false, problem: `${ARTIFACT_PATHS.pitXml} cannot be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The tests that kill `mutations`; only the new test's own methods count when it has any, older tests that also kill are not "the killing test". */
function killersOf(mutations: readonly CertificateMutation[], testClassName: string): string[] {
  const killing = new Set<string>();
  for (const m of mutations) for (const t of m.killingTests) killing.add(t);
  const own = [...killing].filter((t) => t.includes(testClassName));
  return (own.length > 0 ? own : [...killing]).sort(compareCodeUnits);
}

export function featuredCase(cert: StateCertificate, stateDir: string): FeaturedCase {
  const { body } = cert.file;
  const additional = body.additionalKills ?? [];
  return {
    certificate: cert,
    className: body.cluster.className,
    method: body.cluster.method,
    mutations: body.claimed,
    additional,
    statuses: classStatuses(cert, stateDir),
    killingTests: killersOf(body.claimed, body.test.className),
    additionalKillingTests: killersOf(additional, body.test.className),
    assertions: body.audit.assertions,
  };
}
