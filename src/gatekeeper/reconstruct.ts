/**
 * A corrected, derived Gatekeeper summary, rebuilt after the fact from the records the Gatekeeper left behind:
 * run.jsonl (every decision), the class state files and the certificate files. It is keyed by the FULL class name
 * taken from the item key `gatekeeper:<fully.qualified.Class>:<head12>`, so two classes with the same simple name stay
 * apart. Nothing it reads is ever modified, and the original gatekeeper/summary.json is neither replaced nor edited:
 * the derivative is its own file that names the original and the hash of each source.
 *
 * Where a class file and the log disagree the log's latest decision wins and the disagreement is listed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { compareCodeUnits } from "../compare.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import { isRecord } from "../json.js";
import { readJsonl, type LogRecord } from "../log/jsonl.js";
import { readStateCertificates } from "../gazette/certificates.js";
import { LOG_FILE } from "../workflow/coordinator.js";
import { GATEKEEPER_DIR, readClassStates, simpleNameOf, SUMMARY_FILE } from "./summary.js";
import { SUMMARY_SCHEMA, type ClassState, type GatekeeperSummary, type GatekeeperSummaryClass, type SonarStatus, type SummaryCertificate } from "./types.js";

/** Default output, relative to the state directory. */
export const CORRECTED_SUMMARY_NAME = `${GATEKEEPER_DIR}/summary.corrected.json`;

const KEY_PATTERN = /^gatekeeper:(.+):([0-9a-f]{12})$/;
const SONAR_STATUSES: ReadonlySet<string> = new Set<SonarStatus>(["OK", "ERROR", "PENDING", "MISSING", "TIMEOUT"]);
const PROTECTED_PREFIXES: readonly string[] = [`${GATEKEEPER_DIR}/classes/`, "certificates/", "artifacts/"];

export class ReconstructError extends Error {
  override readonly name = "ReconstructError";
}

export interface SourceHash {
  /** Relative to the state directory, with "/" separators. */
  readonly path: string;
  readonly sha256: string;
}

/** One place where a class file and the log said different things; the log's value is the one used. */
export interface Discrepancy {
  readonly className: string;
  readonly field: string;
  readonly classFile: unknown;
  readonly log: unknown;
}

export interface DerivedGatekeeperSummary extends GatekeeperSummary {
  readonly derived: true;
  readonly derivedAt: string;
  readonly derivedFrom: { readonly runLog: SourceHash; readonly summary: SourceHash };
  readonly note: string;
  readonly discrepancies: readonly Discrepancy[];
  /** Values that no record states and that were worked out from other records, in words. */
  readonly inferred: readonly string[];
  /** Values copied from another record (not worked out), each with the record it came from. */
  readonly sources: readonly string[];
}

export interface ReconstructOptions {
  readonly stateDir: string;
  /** Absolute path of the output file; it must lie inside the state directory. */
  readonly outPath: string;
  readonly now: Date;
}

interface Reissue {
  readonly id: string;
  readonly supersedes: string | null;
  readonly head: string | null;
}

/** What the log says about one class; undefined means the log does not say. */
interface LogClass {
  readonly className: string;
  readonly headPrefix: string;
  simple?: string | undefined;
  branch?: string | undefined;
  head?: string | undefined;
  blocker?: string | null | undefined;
  sonar?: SonarStatus | undefined;
  prNumber?: number | undefined;
  /** The latest item (log order) that worked on the class. */
  lastItem: string;
  readonly corrections: Map<string, number>;
  readonly reissues: Reissue[];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fold(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function relPath(stateDir: string, path: string): string {
  return relative(stateDir, path).split(sep).join("/");
}

function classOfEvent(classes: Map<string, LogClass>, itemClass: Map<string, string>, r: LogRecord): LogClass | undefined {
  const name = r.item === undefined ? undefined : itemClass.get(r.item);
  return name === undefined ? undefined : classes.get(name);
}

/** Folds the Gatekeeper's events, in log order, into what each class's latest decision was. */
function readLog(records: readonly LogRecord[]): Map<string, LogClass> {
  const classes = new Map<string, LogClass>();
  const itemClass = new Map<string, string>();
  for (const r of records) {
    if ((r.event === "item.started" || r.event === "item.resumed") && r.item !== undefined) {
      const match = KEY_PATTERN.exec(str(r["key"]) ?? "");
      if (match === null) continue;
      const className = match[1] ?? "";
      itemClass.set(r.item, className);
      const known = classes.get(className);
      if (known === undefined) classes.set(className, { className, headPrefix: match[2] ?? "", lastItem: r.item, corrections: new Map(), reissues: [] });
      else known.lastItem = r.item;
      continue;
    }
    const c = classOfEvent(classes, itemClass, r);
    if (c === undefined || r.item === undefined) continue;
    c.lastItem = r.item;
    switch (r.event) {
      case "gatekeeper.planned": {
        const problem = r["problem"];
        c.simple = str(r["class"]) ?? c.simple;
        c.head = str(r["head"]) ?? c.head;
        c.branch = str(r["branch"]) ?? c.branch;
        c.blocker = typeof problem === "string" && problem !== "" ? problem : null;
        break;
      }
      case "gatekeeper.step":
        c.head = str(r["head"]) ?? c.head;
        if ("blocker" in r) c.blocker = str(r["blocker"]) ?? null;
        break;
      case "gatekeeper.correction_committed":
        c.head = str(r["head"]) ?? c.head;
        c.corrections.set(r.item, (c.corrections.get(r.item) ?? 0) + 1);
        break;
      case "gatekeeper.decision": {
        const gate = str(r["gate"]);
        if (gate !== undefined && SONAR_STATUSES.has(gate)) c.sonar = gate as SonarStatus;
        break;
      }
      case "gatekeeper.sonar_blocked": {
        const status = str(r["status"]);
        if (status !== undefined && SONAR_STATUSES.has(status)) c.sonar = status as SonarStatus;
        break;
      }
      case "gatekeeper.class_done": {
        const sonar = str(r["sonar"]);
        c.simple = str(r["class"]) ?? c.simple;
        c.head = str(r["head"]) ?? c.head;
        c.blocker = str(r["blocker"]) ?? null;
        if (sonar !== undefined && SONAR_STATUSES.has(sonar)) c.sonar = sonar as SonarStatus;
        break;
      }
      case "effect.confirmed": {
        const kind = str(r["kind"]);
        const reference = str(r["reference"]);
        if (kind === "github-pr" && reference !== undefined) {
          const n = /^#(\d+)$/.exec(reference);
          if (n !== null) c.prNumber = Number(n[1]);
        } else if (kind === "github-push" && reference !== undefined && c.branch === undefined) {
          c.branch = reference.split("@")[0];
        }
        break;
      }
      case "certificate.reissued": {
        const id = str(r["id"]);
        if (id !== undefined) c.reissues.push({ id, supersedes: str(r["supersedes"]) ?? null, head: str(r["head"]) ?? null });
        break;
      }
      default:
        break;
    }
  }
  return classes;
}

interface CertEntry {
  commit: string | null;
  supersedes: string | null;
}

/** The certificates of a class: its certificate files, the class file's list and the reissue events, merged by full id. */
function certificatesOf(
  className: string,
  log: LogClass,
  file: ClassState | undefined,
  stateCerts: ReturnType<typeof readStateCertificates>["certificates"],
  discrepancies: Discrepancy[],
): SummaryCertificate[] {
  const entries = new Map<string, CertEntry>();
  for (const c of stateCerts) {
    if (c.file.body.cluster.className !== className) continue;
    entries.set(c.file.certificate_id, { commit: c.file.body.target.finalCandidateCommit, supersedes: null });
  }
  for (const c of file?.certificates ?? []) {
    const known = entries.get(c.id);
    if (known === undefined) entries.set(c.id, { commit: c.commit, supersedes: c.supersedes });
    else known.supersedes = c.supersedes;
  }
  for (const e of log.reissues) {
    const known = entries.get(e.id);
    if (known === undefined) entries.set(e.id, { commit: e.head, supersedes: e.supersedes });
    else known.supersedes = e.supersedes;
    if (e.supersedes !== null && !entries.has(e.supersedes)) entries.set(e.supersedes, { commit: null, supersedes: null });
  }
  const superseded = new Set<string>();
  for (const e of entries.values()) if (e.supersedes !== null) superseded.add(e.supersedes);
  const depth = (id: string, seen = new Set<string>()): number => {
    const parent = entries.get(id)?.supersedes ?? null;
    if (parent === null || seen.has(id)) return 0;
    seen.add(id);
    return 1 + depth(parent, seen);
  };
  const out = [...entries.entries()]
    .map(([id, e]): SummaryCertificate => ({ id, current: !superseded.has(id), supersedes: e.supersedes }))
    .sort((a, b) => depth(a.id) - depth(b.id) || compareCodeUnits(a.id, b.id));
  for (const c of file?.certificates ?? []) {
    const computed = out.find((x) => x.id === c.id);
    if (computed !== undefined && computed.current !== c.final) {
      discrepancies.push({ className, field: `certificates.${c.id.slice(0, 12)}.current`, classFile: c.final, log: computed.current });
    }
  }
  return out;
}

function note(
  discrepancies: Discrepancy[],
  className: string,
  field: string,
  classFile: unknown,
  log: unknown,
): void {
  if (classFile !== undefined && JSON.stringify(classFile) !== JSON.stringify(log)) discrepancies.push({ className, field, classFile, log });
}

interface ExternalSonar {
  readonly id: string;
  readonly relPath: string;
  readonly pullRequest: number;
  readonly url: string;
  readonly analysis: string | null;
}

/** The latest recorded external block, with a link, of a current certificate of the class whose head and pull request are the given ones. */
function externalOf(
  className: string,
  certificates: readonly SummaryCertificate[],
  stateCerts: ReturnType<typeof readStateCertificates>["certificates"],
  head: string,
  prNumber: number | undefined,
): ExternalSonar | null {
  if (prNumber === undefined) return null;
  const current = new Set(certificates.filter((c) => c.current).map((c) => c.id));
  let best: { found: ExternalSonar; checkedAt: string } | null = null;
  for (const c of stateCerts) {
    const ext = c.file.external;
    if (!current.has(c.file.certificate_id) || c.file.body.cluster.className !== className) continue;
    if (ext.state !== "recorded" || ext.pullRequest !== prNumber || ext.head !== head || ext.url === null) continue;
    if (best === null || compareCodeUnits(ext.checkedAt, best.checkedAt) > 0) {
      best = { found: { id: c.file.certificate_id, relPath: c.relPath, pullRequest: ext.pullRequest, url: ext.url, analysis: ext.analysis }, checkedAt: ext.checkedAt };
    }
  }
  return best === null ? null : best.found;
}

function prUrlPrefix(classes: readonly GatekeeperSummaryClass[]): string | null {
  for (const c of classes) {
    const match = c.pr === null ? null : /^(.*\/pull\/)\d+$/.exec(c.pr.url);
    if (match !== null) return match[1] ?? null;
  }
  return null;
}

/** The refusals that protect the original records. */
function checkOutput(stateDir: string, outPath: string): void {
  const out = resolve(outPath);
  const rel = relPath(resolve(stateDir), out);
  if (rel === "" || rel.startsWith("../") || rel === ".." || /^[A-Za-z]:/.test(rel)) throw new ReconstructError("The output file must lie inside the state directory.");
  if (fold(rel) === fold(`${GATEKEEPER_DIR}/${SUMMARY_FILE}`)) throw new ReconstructError(`Refusing to write over ${GATEKEEPER_DIR}/${SUMMARY_FILE}: the original edition is preserved.`);
  if (fold(rel) === fold(LOG_FILE) || PROTECTED_PREFIXES.some((p) => fold(rel).startsWith(fold(p)))) {
    throw new ReconstructError(`Refusing to write ${rel}: it is part of the campaign's records.`);
  }
  if (!existsSync(out)) return;
  if (statSync(out).isDirectory()) throw new ReconstructError(`${rel} is a directory.`);
  let previous: unknown;
  try {
    previous = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    previous = undefined;
  }
  if (!isRecord(previous) || previous["derived"] !== true || previous["schema"] !== SUMMARY_SCHEMA) {
    throw new ReconstructError(`Refusing to overwrite ${rel}: it exists and is not a previous derived summary.`);
  }
}

export const DERIVED_NOTE =
  "CORRECTED DERIVATIVE: rebuilt from run.jsonl, the class state files and the certificate files after the campaign. " +
  "The original gatekeeper/summary.json is preserved unchanged; where a class file and the log disagree, the log's latest decision is used and listed in discrepancies.";

/** Rebuilds the summary and writes it to `outPath`; returns what was written. */
export function reconstructGatekeeperSummary(options: ReconstructOptions): DerivedGatekeeperSummary {
  const stateDir = resolve(options.stateDir);
  checkOutput(stateDir, options.outPath);
  const logPath = resolve(stateDir, LOG_FILE);
  const summaryPath = resolve(stateDir, GATEKEEPER_DIR, SUMMARY_FILE);
  if (!existsSync(logPath)) throw new ReconstructError(`The state holds no ${LOG_FILE}.`);
  if (!existsSync(summaryPath)) throw new ReconstructError(`The state holds no ${GATEKEEPER_DIR}/${SUMMARY_FILE}; there is no original edition to correct.`);
  const read = readJsonl(logPath);
  const logClasses = readLog(read.records);
  if (logClasses.size === 0) throw new ReconstructError(`${LOG_FILE} holds no Gatekeeper items (keys gatekeeper:<class>:<head>).`);
  const files = new Map(readClassStates(stateDir).map((s) => [s.className, s]));
  const stateCerts = readStateCertificates(stateDir).certificates;
  const discrepancies: Discrepancy[] = [];
  const inferred: string[] = [];
  const sources: string[] = [];

  const entries = [...logClasses.values()]
    .sort((a, b) => compareCodeUnits(a.className, b.className))
    .map((log): GatekeeperSummaryClass => {
      const file = files.get(log.className);
      const field = (name: string, fileValue: unknown, logValue: unknown): void => {
        if (logValue !== undefined) note(discrepancies, log.className, name, file === undefined ? undefined : fileValue, logValue);
      };
      field("branch", file?.branch, log.branch);
      field("head", file?.head, log.head);
      field("blocker", file?.blocker, log.blocker);
      field("sonar.status", file?.sonar.status, log.sonar);
      field("pr.number", file?.pr?.number ?? null, log.prNumber);
      const head = log.head ?? file?.head ?? log.headPrefix;
      const sonarStatus = log.sonar ?? file?.sonar.status ?? "MISSING";
      const sameAnalysis = file !== undefined && file.sonar.status === sonarStatus;
      const rounds = log.corrections.get(log.lastItem) ?? 0;
      field("correctionRounds", file?.correctionRounds, rounds);
      const prNumber = log.prNumber ?? file?.pr?.number;
      const filePr = file?.pr !== undefined && file.pr !== null && file.pr.number === prNumber ? file.pr : null;
      const certificates = certificatesOf(log.className, log, file, stateCerts, discrepancies);
      // No class file (it was overwritten): the SonarQube link comes from the external block of a current certificate of this head and pull request.
      const external = file === undefined ? externalOf(log.className, certificates, stateCerts, head, prNumber) : null;
      if (external !== null) {
        sources.push(`${log.className}: the SonarQube url and analysis date are taken from the external block of certificate ${external.id} (${external.relPath}/certificate.json), whose head and pull request #${external.pullRequest} match`);
      }
      const sonarUrl = external !== null ? external.url : sameAnalysis ? (file?.sonar.url ?? null) : null;
      const sonarDate = external !== null ? external.analysis : sameAnalysis ? (file?.sonar.analysisDate ?? null) : null;
      return {
        class: log.simple ?? file?.class ?? simpleNameOf(log.className),
        className: log.className,
        branch: log.branch ?? file?.branch ?? "",
        head,
        pr: prNumber === undefined ? null : { number: prNumber, url: filePr?.url ?? "" },
        sonar: { status: sonarStatus, analysisDate: sonarDate, url: sonarUrl },
        correctionRounds: rounds,
        blocker: log.blocker !== undefined ? log.blocker : (file?.blocker ?? null),
        certificates,
      };
    });

  // A pull request whose URL no class file holds (its file was overwritten): the URL pattern of the other pull requests.
  const prefix = prUrlPrefix(entries);
  const classes = entries.map((c) => {
    if (c.pr === null || c.pr.url !== "") return c;
    if (prefix === null) return { ...c, pr: { number: c.pr.number, url: "" } };
    inferred.push(`${c.className}: the URL of pull request #${c.pr.number} follows the pattern of the other pull requests (${prefix}<number>); no class file records it`);
    return { ...c, pr: { number: c.pr.number, url: `${prefix}${c.pr.number}` } };
  });

  const derivedAt = options.now.toISOString();
  const first = read.records[0];
  const summary: DerivedGatekeeperSummary = {
    schema: SUMMARY_SCHEMA,
    campaign: first?.campaign ?? "",
    generatedAt: derivedAt,
    derived: true,
    derivedAt,
    derivedFrom: {
      runLog: { path: LOG_FILE, sha256: sha256File(logPath) },
      summary: { path: `${GATEKEEPER_DIR}/${SUMMARY_FILE}`, sha256: sha256File(summaryPath) },
    },
    note: DERIVED_NOTE,
    discrepancies,
    inferred,
    sources,
    classes,
  };
  writeJsonAtomic(resolve(options.outPath), summary);
  return summary;
}
