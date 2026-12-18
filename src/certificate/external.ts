/**
 * Records the external (SonarQube) result in an existing certificate.
 *
 * Only the `external` block and the `provisional` flag derived from it change. The body and the certificate id are not
 * touched: the id is checked against the body before and after, and a certificate whose body does not match its id is
 * refused. The files are replaced atomically, certificate.json last.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../fs/atomic.js";
import {
  CERTIFICATE_FILE,
  CERTIFICATE_MARKDOWN,
  certificateIdOf,
  certificateJson,
  parseCertificate,
  renderMarkdown,
  withExternal,
  type CertificateFile,
  type ExternalRecord,
} from "./certificate.js";

export class ExternalRecordError extends Error {
  override readonly name = "ExternalRecordError";
}

export interface SonarResultInput {
  readonly sonarProject: string;
  readonly pullRequest: number;
  /** The analysis date SonarQube reports. */
  readonly analysisDate: string | null;
  /** The commit SonarQube analysed. */
  readonly head: string;
  readonly status: string;
  readonly checkedAt: string;
  readonly url: string | null;
}

/** A recorded external block for a SonarQube result. */
export function recordedExternal(input: SonarResultInput): ExternalRecord {
  return {
    state: "recorded",
    sonarProject: input.sonarProject,
    pullRequest: input.pullRequest,
    analysis: input.analysisDate,
    head: input.head,
    status: input.status,
    checkedAt: input.checkedAt,
    url: input.url,
  };
}

function readCertificate(dir: string): CertificateFile {
  const parsed = parseCertificate(JSON.parse(readFileSync(join(dir, CERTIFICATE_FILE), "utf8")));
  if (!parsed.ok) throw new ExternalRecordError(`${dir}: the certificate cannot be read: ${parsed.error}`);
  if (certificateIdOf(parsed.value.body) !== parsed.value.certificate_id) {
    throw new ExternalRecordError(`${dir}: the certificate body does not match its certificate id; refusing to change it.`);
  }
  return parsed.value;
}

/** Sets the external block of the certificate in `dir`; returns the updated document. */
export function writeExternalBlock(dir: string, external: ExternalRecord): CertificateFile {
  const before = readCertificate(dir);
  const after = withExternal(before, external);
  if (after.certificate_id !== before.certificate_id || certificateIdOf(after.body) !== before.certificate_id) {
    throw new ExternalRecordError(`${dir}: the certificate id would change; refusing.`);
  }
  writeFileAtomic(join(dir, CERTIFICATE_MARKDOWN), renderMarkdown(after));
  writeFileAtomic(join(dir, CERTIFICATE_FILE), certificateJson(after));
  return after;
}
