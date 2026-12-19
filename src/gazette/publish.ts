/**
 * The published edition: a Gazette whose pages sit in a directory of the repository, next to the certificates the
 * repository really holds. A certificate whose complete copy is in the repository is linked and replayed from there;
 * every other certificate is shown by its full id and points to the manifest, which lists all of them by hash.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CERTIFICATE_FILE, parseCertificate } from "../certificate/certificate.js";
import { isRecord } from "../json.js";
import { CERTIFICATES_DIR, GazetteError, type StateCertificate } from "./certificates.js";

/** Shown in place of a link and a replay command for a certificate the repository does not hold. */
export const PRIVATE_ARCHIVE_NOTE = "archive held privately; identity in the manifest";

export interface PublishOptions {
  /** Absolute path of the repository root: the complete certificates are under `<repoRoot>/certificates/<state name>/<dir>/`. */
  readonly repoRoot: string;
  /** Absolute path of the manifest file (a JSON array, one entry per certificate directory). */
  readonly manifestFile: string;
}

export interface PublishedCertificate {
  /** Link from the output directory to the certificate's readable page. */
  readonly href: string;
  /** Certificate directory name, as in the repository and in the replay command. */
  readonly dir: string;
}

export interface PublishContext {
  /** Link from the output directory to the manifest file. */
  readonly manifestHref: string;
  /** State certificate directory name to the complete copy in the repository; absent when the repository does not hold one. */
  readonly published: ReadonlyMap<string, PublishedCertificate>;
  /** The state's certificate directories, all of them. */
  readonly total: number;
  /** Name of the campaign state: the folder under certificates/ and the first part of the replay name. */
  readonly stateName: string;
}

function hrefFrom(outDir: string, target: string): string {
  return relative(outDir, target).split(sep).map(encodeURIComponent).join("/");
}

/** The certificate ids a manifest lists; throws GazetteError when the file is not a manifest. */
export function readManifestIds(manifestFile: string): ReadonlySet<string> {
  if (!existsSync(manifestFile)) throw new GazetteError(`The manifest ${manifestFile} does not exist.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch (error) {
    throw new GazetteError(`The manifest cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new GazetteError("The manifest must be a JSON array with one entry per certificate directory.");
  const ids = new Set<string>();
  for (const entry of parsed as unknown[]) {
    if (!isRecord(entry) || typeof entry["certificate_id"] !== "string") throw new GazetteError("A manifest entry has no certificate_id.");
    ids.add(entry["certificate_id"]);
  }
  return ids;
}

/** The complete copy of `cert` in the repository, or null when there is none or it is another certificate. */
function repositoryCopy(options: PublishOptions, stateName: string, cert: StateCertificate): string | null {
  const dir = join(options.repoRoot, CERTIFICATES_DIR, stateName, cert.dirName);
  const file = join(dir, CERTIFICATE_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = parseCertificate(JSON.parse(readFileSync(file, "utf8")));
    return parsed.ok && parsed.value.certificate_id === cert.file.certificate_id ? dir : null;
  } catch {
    return null;
  }
}

/**
 * Resolves every certificate of the state against the manifest and the repository. A certificate whose id the
 * manifest does not list is a data error: the published edition would name something nobody can check.
 */
export function readPublishContext(options: PublishOptions, outDir: string, stateName: string, certificates: readonly StateCertificate[]): PublishContext {
  const ids = readManifestIds(options.manifestFile);
  const unlisted = certificates.filter((c) => !ids.has(c.file.certificate_id));
  if (unlisted.length > 0) {
    throw new GazetteError(`${unlisted.length} certificate(s) are not in the manifest: ${unlisted.map((c) => `${c.dirName} (${c.file.certificate_id})`).join(", ")}.`);
  }
  const published = new Map<string, PublishedCertificate>();
  for (const cert of certificates) {
    const dir = repositoryCopy(options, stateName, cert);
    if (dir === null) continue;
    const page = existsSync(join(dir, "certificate.md")) ? "certificate.md" : CERTIFICATE_FILE;
    published.set(cert.dirName, { href: hrefFrom(outDir, join(dir, page)), dir: cert.dirName });
  }
  return { manifestHref: hrefFrom(outDir, options.manifestFile), published, total: certificates.length, stateName };
}
