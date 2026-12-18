/**
 * Proof-of-Kill certificates: the canonical body, how it is built from verified evidence, the readable
 * rendering and the on-disk layout.
 *
 *   <dir>/certificate.json   { certificate_id, provisional, body, external }
 *   <dir>/certificate.md     readable view rendered from the JSON
 *   <dir>/artifacts/...      every input the body hashes (test, patch, baseline entries, PIT XML, ...)
 *
 * `certificate_id = sha256(JCS(body))` and lives outside the body. The `external` block (SonarQube) is NOT
 * covered by the id and is therefore not authenticated by it. `provisional` is true until an external result
 * for the exact final commit has passed.
 *
 * Building fails closed: anything missing, inconsistent or unverified throws a {@link CertificateBuildError}
 * that lists every problem found.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { compareCodeUnits } from "../compare.js";
import type {
  Agent,
  ArtifactRef,
  AssertionAudit,
  AuditVerdict,
  Candidate,
  Cluster,
  CostRecord,
  Disposition,
  MutationOutcome,
  MutationRef,
  ParseResult,
  SourceDoc,
  SourceKind,
  SuiteResult,
  TestRun,
  VerifyVerdict,
} from "../contracts.js";
import { AGENTS, DISPOSITIONS, SOURCE_KINDS } from "../contracts.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isRecord } from "../json.js";
import { parseMutationsXml, pitReportProblem } from "../pit/parse.js";
import { verifyQuote } from "../sources/quote.js";
import { canonicalize } from "./jcs.js";

export const CERTIFICATE_SCHEMA = "gs.certificate.v1";
export const BASELINE_CLASS_SCHEMA = "gs.baseline-class.v1";
export const ORIGINAL_RUN_COUNT = 3;

/** Fixed archive locations, relative to the certificate directory. */
export const ARTIFACT_PATHS = {
  test: "artifacts/candidate-test.java",
  patch: "artifacts/candidate.patch",
  baseline: "artifacts/baseline-class.json",
  pitXml: "artifacts/verification-pit.xml",
  audit: "artifacts/audit.json",
  dockerfile: "artifacts/Dockerfile",
  job: "artifacts/job.sh",
  surefireDir: "artifacts/surefire",
  sourcesDir: "artifacts/sources",
} as const;

/**
 * The rule certificate.md follows: it is exactly {@link renderMarkdown} of certificate.json. A certificate records
 * the rule in its body; one without it was made before the rule existed and its certificate.md is not compared.
 */
export const MARKDOWN_RULE = "gs.markdown.v1";

export const CERTIFICATE_FILE = "certificate.json";
export const CERTIFICATE_MARKDOWN = "certificate.md";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/** A cluster mutation with its before and after outcome. */
export interface CertificateMutation {
  readonly key: string;
  readonly displayId: string;
  readonly className: string;
  readonly method: string;
  readonly descriptor: string;
  readonly mutator: string;
  readonly line: number;
  readonly description: string;
  /** PIT status of the mutation without the new test (baseline). */
  readonly before: string;
  /** PIT status of the mutation with the new test (final verification). */
  readonly after: string;
  readonly killingTests: readonly string[];
}

export interface CertificateQuote {
  readonly sourceId: string;
  readonly sourceKind: SourceKind;
  /** Location of the pinned source: URL or repository path. */
  readonly sourceLocation: string;
  /** Commit or page revision of the pinned source. */
  readonly revision: string;
  /** sha256 of the archived source text. */
  readonly sourceSha256: string;
  /** Archive path of the source text, relative to the certificate directory. */
  readonly sourceArtifact: string;
  readonly quote: string;
  /** Where inside the source the Auditor says the quote sits. */
  readonly location: string;
  readonly verified: boolean;
}

export interface CertificateAssertion {
  readonly assertionId: string;
  readonly line: number;
  readonly code: string;
  readonly expected: string;
  readonly quotes: readonly CertificateQuote[];
  readonly explanation: string;
  readonly disposition: Disposition;
  /** Facts the expected value depends on that no source states. Absent in certificates made before the field existed. */
  readonly unsourcedFacts?: readonly string[];
}

export interface CertificateAudit {
  readonly model: string;
  /** Always "llm-judgement": the audit is a model's opinion, not a machine check. */
  readonly label: "llm-judgement";
  readonly candidateSha256: string;
  readonly overall: Disposition;
  readonly failClosedReason: string | null;
  readonly assertions: readonly CertificateAssertion[];
}

export interface CostSummary {
  readonly agent: Agent;
  readonly calls: number;
  readonly unknownCalls: number;
  /** Sum of the calls whose cost is known. */
  readonly knownUsd: number;
  /** `knownUsd` when every call has a known cost, otherwise null. Unknown is never 0. */
  readonly totalUsd: number | null;
}

export interface CertificateVerifier {
  readonly imageId: string;
  readonly baseImageDigest: string;
  readonly dockerfileSha256: string;
  readonly jobSha256: string;
  readonly jdk: string;
  readonly maven: string;
  readonly pit: string;
  readonly junitPlugin: string;
  readonly mutators: string;
  readonly commands: readonly string[];
  /** Version of commons-text the verifier image was built with. Absent in certificates made before it was recorded. */
  readonly commonsTextVersion?: string;
  /** Version of commons-lang3 the verifier image was built with. Absent in certificates made before it was recorded. */
  readonly commonsLang3Version?: string;
  /** PIT threads the verification ran with. Absent in certificates made before reproduction inputs were recorded. */
  readonly threads?: number;
  /** PIT targetClasses and targetTests the verification ran with. Absent in older certificates. */
  readonly targetClasses?: readonly string[];
  readonly targetTests?: string;
}

export interface CertificateBody {
  readonly schema: string;
  readonly campaign: string;
  readonly item: string;
  readonly cluster: {
    readonly id: string;
    readonly className: string;
    readonly method: string;
    readonly descriptor: string;
  };
  readonly target: {
    readonly repository: string;
    readonly upstream: string;
    readonly baseCommit: string;
    readonly finalCandidateCommit: string;
    readonly productionTreeHash: string;
  };
  readonly test: {
    readonly path: string;
    readonly className: string;
    readonly sha256: string;
    readonly artifact: string;
  };
  readonly patch: { readonly sha256: string; readonly artifact: string };
  readonly verifier: CertificateVerifier;
  readonly claimed: readonly CertificateMutation[];
  readonly remaining: readonly CertificateMutation[];
  /**
   * Baseline survivors of the same class, outside the cluster, that the same test also kills. Checked like the
   * claimed ones. Absent in certificates made before the field existed.
   */
  readonly additionalKills?: readonly CertificateMutation[];
  /** New test methods that kill no newly killed mutation (information, never a rejection). Absent in older certificates. */
  readonly nonKillingTests?: readonly string[];
  /** The rule certificate.md follows ({@link MARKDOWN_RULE}). Absent in certificates made before certificate.md was checked. */
  readonly markdownRule?: string;
  readonly runs: { readonly original: readonly TestRun[]; readonly suite: SuiteResult };
  readonly audit: CertificateAudit;
  readonly tirion: { readonly sessionId: string; readonly servedModels: readonly string[] };
  readonly costs: readonly CostSummary[];
  readonly artifacts: readonly ArtifactRef[];
}

export type ExternalRecord =
  | { readonly state: "unavailable"; readonly reason: string }
  | {
      readonly state: "recorded";
      readonly sonarProject: string;
      readonly pullRequest: number;
      readonly analysis: string | null;
      /** The commit SonarQube analysed. Must equal the final candidate commit to count. */
      readonly head: string;
      /** SonarQube quality gate status: "OK", "ERROR", "WARN" or "NONE". Only "OK" passes. */
      readonly status: string;
      readonly checkedAt: string;
      readonly url: string | null;
    };

export interface CertificateFile {
  readonly certificate_id: string;
  readonly provisional: boolean;
  readonly body: CertificateBody;
  readonly external: ExternalRecord;
}

export interface BaselineEntry {
  readonly key: string;
  readonly status: string;
  readonly className: string;
  readonly method: string;
  readonly descriptor: string;
  readonly mutator: string;
  readonly line: number;
}

/** A baseline survivor outside the cluster that the new test killed, with its outcome. */
export interface AdditionalKillInput {
  readonly ref: MutationRef;
  readonly outcome: MutationOutcome;
}

export interface CertificateInput {
  readonly campaign: string;
  readonly item: string;
  readonly cluster: Cluster;
  readonly target: { readonly repository: string; readonly upstream: string; readonly baseCommit: string };
  readonly finalCandidateCommit: string;
  readonly candidate: Candidate;
  /** The base-to-final patch (unified diff, `git diff --binary` style headers). */
  readonly patch: string;
  readonly verdict: VerifyVerdict;
  readonly audit: AuditVerdict;
  /** Every source the audit quotes from, as pinned when the audit ran. */
  readonly sources: readonly SourceDoc[];
  readonly verifier: {
    readonly baseImageDigest: string;
    readonly jdk: string;
    readonly maven: string;
    readonly pit: string;
    readonly junitPlugin: string;
    readonly mutators: string;
    readonly commands: readonly string[];
    readonly commonsTextVersion?: string;
    readonly commonsLang3Version?: string;
    readonly threads?: number;
    readonly targetClasses?: readonly string[];
    readonly targetTests?: string;
  };
  readonly dockerfile: string;
  readonly jobScript: string;
  readonly baselineEntries: readonly BaselineEntry[];
  /** PIT mutations.xml of the final verification run on the class. */
  readonly pitXml: string;
  /** Surefire summaries, e.g. the three original runs and the suite. Names are file-name safe. */
  readonly surefire: readonly { readonly name: string; readonly text: string }[];
  readonly tirionServedModels: readonly string[];
  readonly costs: readonly CostRecord[];
  /** Other survivors of the class killed by the same test. */
  readonly additionalKills?: readonly AdditionalKillInput[];
  readonly nonKillingTests?: readonly string[];
  readonly external?: ExternalRecord;
}

export interface BuiltCertificate {
  readonly certificateId: string;
  readonly document: CertificateFile;
  /** Archive files by path relative to the certificate directory. */
  readonly files: ReadonlyMap<string, Buffer>;
  readonly markdown: string;
}

export class CertificateBuildError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Certificate refused: ${problems.join("; ")}`);
    this.name = "CertificateBuildError";
    this.problems = problems;
  }
}

// ---------------------------------------------------------------------------------------------
// Hashing and small helpers
// ---------------------------------------------------------------------------------------------

export function sha256Of(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** certificate_id: sha256 of the RFC 8785 canonical text of the body. */
export function certificateIdOf(body: CertificateBody): string {
  return sha256Of(canonicalize(body));
}

const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

/** A relative archive path: forward slashes, every segment a plain name, never "." or "..". */
export function isArchivePath(value: string): boolean {
  return value.split("/").every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

/** Normalizes line endings so a quote taken from a CRLF file still matches. */
export function normalizeNewlines(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/**
 * Whether `quote` is in `sourceText` by the same rule the Auditor's quote check uses ({@link verifyQuote}: whitespace
 * and Javadoc stars normalised, at least 12 characters), so a quote the Auditor verified can never fail here.
 */
export function sourceContainsQuote(sourceText: string, quote: string): boolean {
  return verifyQuote({ text: sourceText }, quote) !== null;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareCodeUnits);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = sortedUnique(a);
  const right = sortedUnique(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

// ---------------------------------------------------------------------------------------------
// Patch inspection
// ---------------------------------------------------------------------------------------------

export interface PatchFile {
  readonly path: string;
  readonly isNew: boolean;
  /** Full content of the file when the patch creates it, otherwise null. */
  readonly newContent: string | null;
}

export interface PatchInspection {
  readonly files: readonly PatchFile[];
  readonly problems: readonly string[];
}

const SAFE_REPO_PATH = /^\w[\w./-]*$/;
const DIFF_HEADER = /^diff --git a\/(\S+) b\/(\S+)$/;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const NEW_FILE_MODE = "new file mode 100644";
const INDEX_LINE = /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: 100644)?$/;

function safeRepoPath(path: string): boolean {
  return SAFE_REPO_PATH.test(path) && !path.split("/").some((s) => s === ".." || s === "." || s === "");
}

interface FileState {
  path: string;
  isNew: boolean;
  sawOld: boolean;
  sawNew: boolean;
  added: string[];
  noNewlineAtEnd: boolean;
  hunks: number;
}

/** Consumes one hunk body starting after its header; returns the index of the first line after it. */
function consumeHunk(lines: readonly string[], start: number, header: RegExpExecArray, file: FileState, problems: string[]): number {
  let oldLeft = header[1] === undefined ? 1 : Number(header[1]);
  let newLeft = header[2] === undefined ? 1 : Number(header[2]);
  let i = start;
  while ((oldLeft > 0 || newLeft > 0) && i < lines.length) {
    const line = lines[i] ?? "";
    const tag = line.charAt(0);
    if (tag === "+") {
      newLeft -= 1;
      file.added.push(line.slice(1));
    } else if (tag === "-") {
      oldLeft -= 1;
    } else if (tag === " ") {
      oldLeft -= 1;
      newLeft -= 1;
    } else {
      problems.push(`${file.path}: malformed hunk line ${i + 1}`);
      return lines.length;
    }
    i += 1;
  }
  if (oldLeft !== 0 || newLeft !== 0) {
    problems.push(`${file.path}: hunk is shorter than its header says`);
  }
  if ((lines[i] ?? "").startsWith("\\")) {
    file.noNewlineAtEnd = true;
    i += 1;
  }
  file.hunks += 1;
  return i;
}

function checkHeaderLine(line: string, file: FileState, problems: string[]): void {
  if (line === NEW_FILE_MODE) {
    file.isNew = true;
  } else if (line === `--- a/${file.path}`) {
    file.sawOld = true;
  } else if (line === "--- /dev/null" && file.isNew) {
    file.sawOld = true;
  } else if (line === `+++ b/${file.path}`) {
    file.sawNew = true;
  } else if (!INDEX_LINE.test(line)) {
    problems.push(`${file.path}: unsupported patch header ${JSON.stringify(line.slice(0, 80))} (deletes, renames, mode changes and binary data are refused)`);
  }
}

function finishFile(file: FileState, files: PatchFile[], problems: string[]): void {
  if (!file.sawOld || !file.sawNew || file.hunks === 0) {
    problems.push(`${file.path}: patch section lacks ---/+++ headers or hunks`);
  }
  let newContent: string | null = null;
  if (file.isNew && file.added.length > 0) {
    newContent = file.added.join("\n") + (file.noNewlineAtEnd ? "" : "\n");
  }
  files.push({ path: file.path, isNew: file.isNew, newContent });
}

function beginFile(line: string, problems: string[]): FileState | null {
  const match = DIFF_HEADER.exec(line);
  if (match === null) {
    problems.push(`unexpected line outside a file section: ${JSON.stringify(line.slice(0, 80))}`);
    return null;
  }
  const [, a = "", b = ""] = match;
  if (a !== b || !safeRepoPath(a)) {
    problems.push(`unsupported file header ${JSON.stringify(line.slice(0, 120))}`);
    return null;
  }
  return { path: a, isNew: false, sawOld: false, sawNew: false, added: [], noNewlineAtEnd: false, hunks: 0 };
}

/**
 * Strictly reads a unified diff. Only plain additions and modifications of regular files (mode 100644) are
 * understood; deletes, renames, copies, mode changes, symlinks and binary patches are problems. The result lists
 * every file the patch touches, so a patch smuggling a second file cannot pass as a one-file patch.
 */
export function inspectPatch(patch: string): PatchInspection {
  const problems: string[] = [];
  const files: PatchFile[] = [];
  if (patch.trim() === "") {
    return { files, problems: ["the patch is empty"] };
  }
  const lines = patch.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  let current: FileState | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const hunk = current === null ? null : HUNK_HEADER.exec(line);
    if (line.startsWith("diff ")) {
      if (current !== null) finishFile(current, files, problems);
      current = beginFile(line, problems);
      i += 1;
    } else if (current === null) {
      problems.push(`unexpected line outside a file section: ${JSON.stringify(line.slice(0, 80))}`);
      i += 1;
    } else if (hunk !== null) {
      i = consumeHunk(lines, i + 1, hunk, current, problems);
    } else {
      checkHeaderLine(line, current, problems);
      i += 1;
    }
  }
  if (current !== null) finishFile(current, files, problems);
  return { files, problems: sortedUnique(problems) };
}

/** Problems that keep `patch` from being a patch of exactly the one permitted test file. */
export function patchProblems(patch: string, testPath: string): string[] {
  const inspection = inspectPatch(patch);
  const problems = [...inspection.problems];
  if (inspection.files.length !== 1) {
    problems.push(`the patch touches ${inspection.files.length} files; exactly one test file is allowed`);
  }
  for (const file of inspection.files) {
    if (file.path !== testPath) {
      problems.push(`the patch changes ${file.path}, which is not the test file ${testPath}`);
    }
  }
  return problems;
}

export function isTestSourcePath(path: string): boolean {
  return safeRepoPath(path) && path.startsWith("src/test/java/") && path.endsWith(".java");
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

interface ArchiveSet {
  readonly files: Map<string, Buffer>;
  readonly refs: Map<string, ArtifactRef>;
}

function addArtifact(archive: ArchiveSet, name: string, path: string, data: string | Uint8Array): ArtifactRef {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const ref: ArtifactRef = { name, path, sha256: sha256Of(buffer) };
  archive.files.set(path, buffer);
  archive.refs.set(path, ref);
  return ref;
}

function requireValue(condition: boolean, message: string, problems: string[]): void {
  if (!condition) {
    problems.push(message);
  }
}

function checkCandidate(input: CertificateInput, problems: string[]): void {
  const { candidate, cluster, target, verdict } = input;
  requireValue(COMMIT.test(target.baseCommit), "base commit must be a 40-character lowercase hex SHA", problems);
  requireValue(COMMIT.test(input.finalCandidateCommit), "final candidate commit must be a 40-character lowercase hex SHA", problems);
  requireValue(candidate.baseCommit === target.baseCommit, "the candidate was written against a different base commit", problems);
  requireValue(candidate.clusterId === cluster.id, "the candidate belongs to a different cluster", problems);
  requireValue(candidate.className === cluster.className, "the candidate belongs to a different class", problems);
  requireValue(isTestSourcePath(candidate.testPath), "the test path must be a .java file under src/test/java/", problems);
  requireValue(sha256Of(candidate.content) === candidate.contentSha256, "the candidate hash does not match its content", problems);
  requireValue(candidate.tirionSessionId.trim() !== "", "the Tirion session id is missing", problems);
  requireValue(candidate.testClassName.trim() !== "", "the test class name is missing", problems);
  requireValue(verdict.productionTreeHash.trim() !== "", "the production tree hash is missing", problems);
  requireValue(verdict.imageDigest.trim() !== "", "the verifier image id is missing", problems);
  requireValue(input.tirionServedModels.length > 0, "the served model list is empty", problems);
}

function checkRuns(verdict: VerifyVerdict, problems: string[]): void {
  requireValue(verdict.passed && verdict.stage === "complete", "the verification verdict is not a complete pass", problems);
  requireValue(verdict.runs.length === ORIGINAL_RUN_COUNT, `expected ${ORIGINAL_RUN_COUNT} original runs, got ${verdict.runs.length}`, problems);
  for (const run of verdict.runs) {
    const clean = run.testsRun > 0 && run.failures === 0 && run.errors === 0 && run.skipped === 0;
    requireValue(clean, `original run ${run.index} is not a clean real pass`, problems);
  }
  const suite = verdict.suite;
  if (suite === null) {
    problems.push("the full suite result is missing");
  } else {
    const clean = suite.exitCode === 0 && suite.testsRun > 0 && suite.failures === 0 && suite.errors === 0;
    requireValue(clean, "the full suite did not pass", problems);
  }
}

function toCertificateMutation(ref: MutationRef, outcome: VerifyVerdict["mutations"][number]): CertificateMutation {
  return {
    key: ref.key,
    displayId: ref.displayId,
    className: ref.className,
    method: ref.method,
    descriptor: ref.descriptor,
    mutator: ref.mutator,
    line: ref.line,
    description: ref.description,
    before: outcome.before,
    after: outcome.after,
    killingTests: [...outcome.killingTests].sort(compareCodeUnits),
  };
}

function checkMutations(
  input: CertificateInput,
  problems: string[],
): { claimed: CertificateMutation[]; remaining: CertificateMutation[] } {
  const { cluster, verdict, candidate } = input;
  const outcomes = new Map(verdict.mutations.map((m) => [m.key, m]));
  requireValue(outcomes.size === verdict.mutations.length, "a mutation outcome key is repeated", problems);
  const claimed: CertificateMutation[] = [];
  const remaining: CertificateMutation[] = [];
  for (const ref of cluster.mutations) {
    const outcome = outcomes.get(ref.key);
    if (outcome === undefined) {
      problems.push(`no verification outcome for mutation ${ref.displayId}`);
      continue;
    }
    requireValue(outcome.before === ref.baselineStatus, `mutation ${ref.displayId}: recorded 'before' differs from its baseline status`, problems);
    const entry = toCertificateMutation(ref, outcome);
    if (outcome.killedByNewTest) {
      const named = outcome.killingTests.some((t) => t.includes(candidate.testClassName));
      requireValue(outcome.after === "KILLED" && named, `mutation ${ref.displayId}: claimed as killed but KILLED by the new test is not shown`, problems);
      claimed.push(entry);
    } else {
      remaining.push(entry);
    }
  }
  requireValue(outcomes.size === cluster.mutations.length, "verification outcomes do not match the cluster's mutations", problems);
  requireValue(claimed.length >= 1, "no mutation is claimed as newly killed", problems);
  requireValue(sameSet(claimed.map((m) => m.key), verdict.newlyKilled), "newlyKilled does not match the claimed mutations", problems);
  return { claimed, remaining };
}

/** The additional kills as certificate entries; each one must be shown killed by the new test and be a survivor of the class. */
function checkAdditionalKills(input: CertificateInput, problems: string[]): CertificateMutation[] {
  const { cluster, candidate } = input;
  const clusterKeys = new Set(cluster.mutations.map((m) => m.key));
  const seen = new Set<string>();
  const entries: CertificateMutation[] = [];
  for (const { ref, outcome } of input.additionalKills ?? []) {
    const label = `additional kill ${ref.displayId}`;
    requireValue(ref.key === outcome.key, `${label}: the outcome belongs to another mutation`, problems);
    requireValue(!clusterKeys.has(ref.key) && !seen.has(ref.key), `${label}: belongs to the cluster or is listed twice`, problems);
    seen.add(ref.key);
    requireValue(ref.className === cluster.className, `${label}: is not a mutation of ${cluster.className}`, problems);
    requireValue(outcome.before === ref.baselineStatus, `${label}: recorded 'before' differs from its baseline status`, problems);
    const named = outcome.killingTests.some((t) => t.includes(candidate.testClassName));
    requireValue(outcome.killedByNewTest && outcome.after === "KILLED" && named, `${label}: KILLED by the new test is not shown`, problems);
    entries.push(toCertificateMutation(ref, outcome));
  }
  return entries;
}

function checkBaselineEntries(input: CertificateInput, problems: string[]): void {
  const byKey = new Map(input.baselineEntries.map((e) => [e.key, e]));
  const refs = [...input.cluster.mutations, ...(input.additionalKills ?? []).map((k) => k.ref)];
  for (const ref of refs) {
    const entry = byKey.get(ref.key);
    requireValue(entry?.status === ref.baselineStatus, `baseline entries lack mutation ${ref.displayId} with status ${ref.baselineStatus}`, problems);
  }
}

function checkPitXml(input: CertificateInput, all: readonly CertificateMutation[], problems: string[]): void {
  try {
    const report = parseMutationsXml(input.pitXml);
    const incomplete = pitReportProblem(report);
    requireValue(incomplete === null, `the verification PIT report is unusable: ${incomplete ?? ""}`, problems);
    const byKey = new Map(report.mutations.map((m) => [m.key, m]));
    for (const m of all) {
      const found = byKey.get(m.key);
      const matches = found?.status === m.after && sameSet(found.killingTests, m.killingTests);
      requireValue(matches, `the PIT report does not show mutation ${m.displayId} as ${m.after} with the recorded killing tests`, problems);
    }
  } catch (error) {
    problems.push(`the verification PIT report cannot be used: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkPatch(input: CertificateInput, problems: string[]): void {
  problems.push(...patchProblems(input.patch, input.candidate.testPath));
  const inspection = inspectPatch(input.patch);
  const only = inspection.files[0];
  if (only?.newContent !== null && only?.newContent !== undefined) {
    requireValue(only.newContent === input.candidate.content, "the patch creates different content than the candidate test", problems);
  }
}

function archiveSources(
  input: CertificateInput,
  archive: ArchiveSet,
  problems: string[],
): Map<string, { source: SourceDoc; path: string }> {
  const byId = new Map(input.sources.map((s) => [s.id, s]));
  const used = new Map<string, { source: SourceDoc; path: string }>();
  for (const assertion of input.audit.assertions) {
    for (const q of assertion.quotes) {
      const source = byId.get(q.sourceId);
      if (source === undefined) {
        problems.push(`assertion ${assertion.assertionId} quotes unknown source ${JSON.stringify(q.sourceId)}`);
        continue;
      }
      if (!used.has(source.id)) {
        const path = `${ARTIFACT_PATHS.sourcesDir}/source-${used.size + 1}.txt`;
        used.set(source.id, { source, path });
        addArtifact(archive, `source:${source.id}`, path, source.text);
      }
      requireValue(sha256Of(source.text) === source.sha256, `source ${source.id}: text does not match its recorded sha256`, problems);
      requireValue(sourceContainsQuote(source.text, q.quote), `assertion ${assertion.assertionId}: quote is not in source ${source.id}`, problems);
    }
  }
  return used;
}

function checkAudit(input: CertificateInput, problems: string[]): void {
  const { audit, candidate } = input;
  requireValue(audit.candidateSha256 === candidate.contentSha256, "the audit covers a different candidate revision", problems);
  requireValue(audit.overall === "SUPPORTED" && audit.failClosedReason === null, "the audit verdict is not SUPPORTED", problems);
  requireValue(audit.assertions.length > 0, "the audit covers no assertion", problems);
  requireValue(audit.label === "llm-judgement", "the audit must be labelled llm-judgement", problems);
  for (const a of audit.assertions) {
    requireValue(a.disposition === "SUPPORTED", `assertion ${a.assertionId} is ${a.disposition}`, problems);
    requireValue(a.unsourcedFacts.length === 0, `assertion ${a.assertionId} depends on facts no source states`, problems);
    requireValue(a.quotes.length > 0, `assertion ${a.assertionId} has no quote`, problems);
    requireValue(a.quotes.every((q) => q.verified), `assertion ${a.assertionId} has a quote that was not verified`, problems);
  }
}

function toCertificateAssertion(
  a: AssertionAudit,
  used: ReadonlyMap<string, { source: SourceDoc; path: string }>,
): CertificateAssertion {
  return {
    assertionId: a.assertionId,
    line: a.line,
    code: a.code,
    expected: a.expected,
    quotes: a.quotes.map((q) => {
      const entry = used.get(q.sourceId);
      return {
        sourceId: q.sourceId,
        sourceKind: q.sourceKind,
        sourceLocation: entry?.source.location ?? "",
        revision: entry?.source.revision ?? "",
        sourceSha256: entry?.source.sha256 ?? "",
        sourceArtifact: entry?.path ?? "",
        quote: q.quote,
        location: q.location,
        verified: q.verified,
      };
    }),
    explanation: a.explanation,
    disposition: a.disposition,
    unsourcedFacts: [...a.unsourcedFacts],
  };
}

/** Per-agent cost totals. A call with an unknown cost makes the agent's total null, never 0. */
export function summarizeCosts(records: readonly CostRecord[]): CostSummary[] {
  return AGENTS.flatMap((agent) => {
    const calls = records.filter((r) => r.agent === agent);
    if (calls.length === 0) {
      return [];
    }
    const unknownCalls = calls.filter((r) => r.costUsd === null).length;
    const micros = calls.reduce((sum, r) => sum + Math.round((r.costUsd ?? 0) * 1_000_000), 0);
    const knownUsd = micros / 1_000_000;
    return [{ agent, calls: calls.length, unknownCalls, knownUsd, totalUsd: unknownCalls === 0 ? knownUsd : null }];
  });
}

function checkSurefireNames(input: CertificateInput, problems: string[]): void {
  const names = input.surefire.map((s) => s.name);
  requireValue(names.length > 0, "no surefire summary is attached", problems);
  requireValue(new Set(names).size === names.length, "a surefire summary name is repeated", problems);
  for (const name of names) {
    requireValue(SEGMENT.test(name), `surefire summary name ${JSON.stringify(name)} is not a plain file name`, problems);
  }
}

function checkRequiredText(input: CertificateInput, problems: string[]): void {
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["campaign", input.campaign],
    ["item", input.item],
    ["repository", input.target.repository],
    ["upstream", input.target.upstream],
    ["base image digest", input.verifier.baseImageDigest],
    ["JDK version", input.verifier.jdk],
    ["Maven version", input.verifier.maven],
    ["PIT version", input.verifier.pit],
    ["junit plugin version", input.verifier.junitPlugin],
    ["mutators", input.verifier.mutators],
    ["Dockerfile", input.dockerfile],
    ["job script", input.jobScript],
  ];
  for (const [label, value] of fields) {
    requireValue(value.trim() !== "", `${label} is missing`, problems);
  }
  requireValue(input.verifier.commands.length > 0, "the exact commands are missing", problems);
}

/** Provisional until a recorded SonarQube result for the exact final commit passed. */
export function isProvisional(body: CertificateBody, external: ExternalRecord): boolean {
  return !(
    external.state === "recorded" &&
    external.head === body.target.finalCandidateCommit &&
    external.status === "OK"
  );
}

/**
 * Builds a certificate from verified evidence. Throws {@link CertificateBuildError} listing every problem when
 * the evidence is incomplete or inconsistent; there is no partial certificate.
 */
export function buildCertificate(input: CertificateInput): BuiltCertificate {
  const problems: string[] = [];
  checkCandidate(input, problems);
  checkRuns(input.verdict, problems);
  checkPatch(input, problems);
  checkAudit(input, problems);
  checkBaselineEntries(input, problems);
  checkSurefireNames(input, problems);
  checkRequiredText(input, problems);
  const { claimed, remaining } = checkMutations(input, problems);
  const additionalKills = checkAdditionalKills(input, problems);
  checkPitXml(input, [...claimed, ...remaining, ...additionalKills], problems);

  const archive: ArchiveSet = { files: new Map(), refs: new Map() };
  const used = archiveSources(input, archive, problems);
  if (problems.length > 0) {
    throw new CertificateBuildError(problems);
  }

  const test = addArtifact(archive, "candidate-test", ARTIFACT_PATHS.test, input.candidate.content);
  const patch = addArtifact(archive, "patch", ARTIFACT_PATHS.patch, input.patch);
  const dockerfile = addArtifact(archive, "dockerfile", ARTIFACT_PATHS.dockerfile, input.dockerfile);
  const job = addArtifact(archive, "job-script", ARTIFACT_PATHS.job, input.jobScript);
  addArtifact(archive, "verification-pit-xml", ARTIFACT_PATHS.pitXml, input.pitXml);
  addArtifact(archive, "audit", ARTIFACT_PATHS.audit, `${JSON.stringify(input.audit, null, 2)}\n`);
  addArtifact(
    archive,
    "baseline-class",
    ARTIFACT_PATHS.baseline,
    `${JSON.stringify({ schema: BASELINE_CLASS_SCHEMA, className: input.cluster.className, entries: input.baselineEntries }, null, 2)}\n`,
  );
  for (const s of input.surefire) {
    addArtifact(archive, `surefire:${s.name}`, `${ARTIFACT_PATHS.surefireDir}/${s.name}.txt`, s.text);
  }

  const body: CertificateBody = {
    schema: CERTIFICATE_SCHEMA,
    campaign: input.campaign,
    item: input.item,
    cluster: {
      id: input.cluster.id,
      className: input.cluster.className,
      method: input.cluster.method,
      descriptor: input.cluster.descriptor,
    },
    target: {
      repository: input.target.repository,
      upstream: input.target.upstream,
      baseCommit: input.target.baseCommit,
      finalCandidateCommit: input.finalCandidateCommit,
      productionTreeHash: input.verdict.productionTreeHash,
    },
    test: {
      path: input.candidate.testPath,
      className: input.candidate.testClassName,
      sha256: test.sha256,
      artifact: test.path,
    },
    patch: { sha256: patch.sha256, artifact: patch.path },
    verifier: {
      imageId: input.verdict.imageDigest,
      baseImageDigest: input.verifier.baseImageDigest,
      dockerfileSha256: dockerfile.sha256,
      jobSha256: job.sha256,
      jdk: input.verifier.jdk,
      maven: input.verifier.maven,
      pit: input.verifier.pit,
      junitPlugin: input.verifier.junitPlugin,
      mutators: input.verifier.mutators,
      commands: [...input.verifier.commands],
      ...(input.verifier.commonsTextVersion === undefined ? {} : { commonsTextVersion: input.verifier.commonsTextVersion }),
      ...(input.verifier.commonsLang3Version === undefined ? {} : { commonsLang3Version: input.verifier.commonsLang3Version }),
      ...(input.verifier.threads === undefined ? {} : { threads: input.verifier.threads }),
      ...(input.verifier.targetClasses === undefined ? {} : { targetClasses: [...input.verifier.targetClasses] }),
      ...(input.verifier.targetTests === undefined ? {} : { targetTests: input.verifier.targetTests }),
    },
    claimed,
    remaining,
    additionalKills,
    nonKillingTests: sortedUnique(input.nonKillingTests ?? []),
    markdownRule: MARKDOWN_RULE,
    runs: { original: input.verdict.runs.map((r) => ({ ...r, testNames: [...r.testNames] })), suite: requireSuite(input.verdict) },
    audit: {
      model: input.audit.model,
      label: "llm-judgement",
      candidateSha256: input.audit.candidateSha256,
      overall: input.audit.overall,
      failClosedReason: input.audit.failClosedReason,
      assertions: input.audit.assertions.map((a) => toCertificateAssertion(a, used)),
    },
    tirion: { sessionId: input.candidate.tirionSessionId, servedModels: sortedUnique(input.tirionServedModels) },
    costs: summarizeCosts(input.costs),
    artifacts: [...archive.refs.values()].sort((a, b) => compareCodeUnits(a.path, b.path)),
  };

  const external: ExternalRecord = input.external ?? { state: "unavailable", reason: "no external result recorded yet" };
  const certificateId = certificateIdOf(body);
  const document: CertificateFile = {
    certificate_id: certificateId,
    provisional: isProvisional(body, external),
    body,
    external,
  };
  return { certificateId, document, files: archive.files, markdown: renderMarkdown(document) };
}

function requireSuite(verdict: VerifyVerdict): SuiteResult {
  if (verdict.suite === null) {
    throw new CertificateBuildError(["the full suite result is missing"]);
  }
  return { ...verdict.suite, checks: [...verdict.suite.checks] };
}

// ---------------------------------------------------------------------------------------------
// Readable rendering
// ---------------------------------------------------------------------------------------------

/** Inline code that survives backticks inside the text. */
function code(text: string): string {
  const flat = text.replaceAll(/\s+/g, " ");
  return flat.includes("`") ? `\`\` ${flat} \`\`` : `\`${flat}\``;
}

function mutationLines(m: CertificateMutation): string[] {
  const tests = m.killingTests.length === 0 ? "none" : m.killingTests.map(code).join(", ");
  const location = code(`${m.className}.${m.method}${m.descriptor}`);
  return [
    `- ${code(m.displayId)} in ${location}, line ${m.line}, ${code(m.mutator)}`,
    `  - change: ${m.description === "" ? "(no description)" : m.description}`,
    `  - without the new test: ${m.before}; with it: ${m.after}`,
    `  - killing tests: ${tests}`,
  ];
}

function externalLines(document: CertificateFile): string[] {
  const { external, body } = document;
  if (external.state === "unavailable") {
    return [`External verification (SonarQube): **unavailable** (${external.reason}).`];
  }
  const matches = external.head === body.target.finalCandidateCommit;
  const link = external.url === null ? "" : `, ${external.url}`;
  return [
    `External verification (SonarQube), recorded, not covered by the certificate id:`,
    `- project ${code(external.sonarProject)}, pull request ${external.pullRequest}, analysis ${external.analysis === null ? "n/a" : code(external.analysis)}`,
    `- analysed head ${code(external.head)} (${matches ? "matches" : "DOES NOT MATCH"} the final candidate commit)`,
    `- quality gate status ${code(external.status)}, checked ${external.checkedAt}${link}`,
  ];
}

function assertionLines(a: CertificateAssertion): string[] {
  const lines = [
    `- ${code(a.assertionId)} (test line ${a.line}): ${code(a.code)}`,
    `  - expected value: ${code(a.expected)}`,
    `  - judgement: ${a.disposition}. ${a.explanation}`,
  ];
  if (a.unsourcedFacts !== undefined) {
    lines.push(`  - unsourced facts: ${a.unsourcedFacts.length === 0 ? "none" : a.unsourcedFacts.map(code).join("; ")}`);
  }
  for (const q of a.quotes) {
    lines.push(
      `  - quote from ${q.sourceKind} ${code(q.sourceLocation)} at ${code(q.location)}, revision ${code(q.revision)}, sha256 ${code(q.sourceSha256)}: ${code(q.quote)}`,
    );
  }
  return lines;
}

function costLine(c: CostSummary): string {
  const total = c.totalUsd === null ? `unknown (known part USD ${c.knownUsd})` : `USD ${c.totalUsd}`;
  const unknown = c.unknownCalls > 0 ? `, ${c.unknownCalls} with unknown cost` : "";
  return `- ${c.agent}: ${c.calls} call(s), ${total}${unknown}`;
}

function additionalKillLines(body: CertificateBody): string[] {
  const kills = body.additionalKills;
  if (kills === undefined) return [];
  const intro = `Other baseline survivors of ${code(body.cluster.className)}, outside the cluster, that the same test also kills. They are checked like the claimed ones (archived PIT report and reproduction).`;
  return ["## Additional kills", "", kills.length === 0 ? "None." : intro, ...kills.flatMap(mutationLines), ""];
}

function nonKillingLines(body: CertificateBody): string[] {
  const tests = body.nonKillingTests;
  if (tests === undefined || tests.length === 0) return [];
  return [
    "## New test methods that kill nothing new",
    "",
    "These new test methods passed but are not among the killing tests of any newly killed mutation. This is information; it did not reject the test.",
    ...tests.map((t) => `- ${code(t)}`),
    "",
  ];
}

function dependencyText(verifier: CertificateVerifier): string {
  const parts = [
    verifier.commonsTextVersion === undefined ? null : `commons-text ${verifier.commonsTextVersion}`,
    verifier.commonsLang3Version === undefined ? null : `commons-lang3 ${verifier.commonsLang3Version}`,
  ].filter((p): p is string => p !== null);
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
}

function externalFinalStatus(document: CertificateFile): string {
  const head = document.external.state === "recorded" ? document.external.head : "n/a";
  return `Final: SonarQube OK at ${code(head)}; the external record is not authenticated by the certificate id, and the final candidate commit counts only when REPRODUCED confirms that its tree equals the base commit plus the archived patch.`;
}

/** A plain-language certificate.md rendered from the JSON document. Everything in it comes from `document`. */
export function renderMarkdown(document: CertificateFile): string {
  const { body } = document;
  const status = document.provisional
    ? "**PROVISIONAL**: no passing external result for the final commit is recorded yet."
    : externalFinalStatus(document);
  const lines = [
    `# Proof-of-Kill certificate ${document.certificate_id}`,
    "",
    status,
    "",
    `Campaign ${code(body.campaign)}, item ${code(body.item)}, class ${code(body.cluster.className)}, method ${code(body.cluster.method)}.`,
    `Target ${body.target.repository} (upstream ${body.target.upstream}), base commit ${code(body.target.baseCommit)}, final candidate commit ${code(body.target.finalCandidateCommit)}, production tree ${code(body.target.productionTreeHash)}.`,
    "",
    "## What this certificate shows",
    "",
    `The test file ${code(body.test.path)} (sha256 ${code(body.test.sha256)}) was added on top of unmodified production code.`,
    `It passed on all ${body.runs.original.length} original runs and the full suite, and with it PIT reports the ${body.claimed.length} mutation(s) below as KILLED by a named test, where the original tests left them alive or uncovered.`,
    "Each claimed mutation is a specific, deliberate change to the compiled production code that the old tests did not notice. The new test notices it.",
    "",
    "## What it does not show",
    "",
    "- It does not show the production code is correct in general; it shows these specific behaviours are now checked.",
    "- The audit below is a language model's judgement (label llm-judgement), recorded once. A matching quote proves the text exists in the pinned source; whether it supports the expected value is an opinion, and replaying the certificate re-checks the quotes but does not re-run the model.",
    "- A surviving mutation is a test-coverage finding, not a confirmed defect.",
    "- The external block is recorded text, not authenticated by the certificate id.",
    "",
    "## Claimed mutations",
    "",
    ...body.claimed.flatMap(mutationLines),
    "",
    ...additionalKillLines(body),
    ...nonKillingLines(body),
    "## Remaining mutations of the cluster",
    "",
    ...(body.remaining.length === 0 ? ["None: every mutation of the cluster is claimed."] : body.remaining.flatMap(mutationLines)),
    "",
    "## Runs",
    "",
    ...body.runs.original.map((r) => `- original run ${r.index}: ${r.testsRun} run, ${r.failures} failures, ${r.errors} errors, ${r.skipped} skipped`),
    `- full suite: ${body.runs.suite.testsRun} run, ${body.runs.suite.failures} failures, ${body.runs.suite.errors} errors, ${body.runs.suite.skipped} skipped, exit code ${body.runs.suite.exitCode}`,
    "",
    "## Verifier",
    "",
    `Image ${code(body.verifier.imageId)} on base ${code(body.verifier.baseImageDigest)}; Dockerfile sha256 ${code(body.verifier.dockerfileSha256)}, job sha256 ${code(body.verifier.jobSha256)}.`,
    `JDK ${body.verifier.jdk}, Maven ${body.verifier.maven}, PIT ${body.verifier.pit}, junit plugin ${body.verifier.junitPlugin}, mutators ${code(body.verifier.mutators)}${dependencyText(body.verifier)}.`,
    "Commands:",
    ...body.verifier.commands.map((c) => `- ${code(c)}`),
    "",
    `## Audit (llm-judgement, model ${code(body.audit.model)})`,
    "",
    `Overall: ${body.audit.overall}.`,
    ...body.audit.assertions.flatMap(assertionLines),
    "",
    "## Tirion and cost",
    "",
    `Writer session ${code(body.tirion.sessionId)}, served model(s): ${body.tirion.servedModels.map(code).join(", ")}.`,
    ...body.costs.map(costLine),
    "",
    "## External",
    "",
    ...externalLines(document),
    "",
    "## Replay",
    "",
    `Run ${code("scripts/verify-certificate.sh <this directory name>")}. It prints three separate results: INTEGRITY (hashes and archived evidence), REPRODUCED (rebuild and rerun in the verifier) and EXTERNAL (the recorded SonarQube result). A hash match alone never counts as reproduced.`,
    "",
    "## Artifacts",
    "",
    ...body.artifacts.map((a) => `- ${code(a.path)} sha256 ${code(a.sha256)}`),
    "",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

function jsonText(document: CertificateFile): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Writes the certificate layout into `dir`, which must be absent or empty so that no stale file can sit beside the
 * archive. certificate.json is written last: a directory without it is an unfinished certificate.
 */
export function writeCertificate(dir: string, built: BuiltCertificate): void {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`Certificate directory ${dir} is not empty; refusing to mix files of two certificates.`);
  }
  mkdirSync(dir, { recursive: true });
  for (const [path, data] of built.files) {
    writeFileAtomic(join(dir, ...path.split("/")), data);
  }
  writeFileAtomic(join(dir, CERTIFICATE_MARKDOWN), built.markdown);
  writeFileAtomic(join(dir, CERTIFICATE_FILE), jsonText(built.document));
}

/** Replaces the external block (and the derived provisional flag) of an existing certificate; the body is untouched. */
export function withExternal(document: CertificateFile, external: ExternalRecord): CertificateFile {
  return { ...document, external, provisional: isProvisional(document.body, external) };
}

export function certificateJson(document: CertificateFile): string {
  return jsonText(document);
}

// ---------------------------------------------------------------------------------------------
// Strict parsing of certificate.json (untrusted input: anything unexpected is rejected)
// ---------------------------------------------------------------------------------------------

class CertificateParseError extends Error {}

function bad(path: string, message: string): never {
  throw new CertificateParseError(`${path}: ${message}`);
}

/** `optional` names fields that older certificates lack: they may be absent, and are never defaulted. */
function obj(value: unknown, path: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) return bad(path, "expected an object");
  const missing = keys.filter((k) => !Object.hasOwn(value, k));
  if (missing.length > 0) bad(path, `missing field(s) ${missing.join(", ")}`);
  const extra = Object.keys(value).filter((k) => !keys.includes(k) && !optional.includes(k));
  if (extra.length > 0) bad(path, `unexpected field(s) ${extra.join(", ")}`);
  return value;
}

function str(value: unknown, path: string, nonEmpty = true): string {
  if (typeof value !== "string") return bad(path, "expected a string");
  if (nonEmpty && value.trim() === "") return bad(path, "must not be empty");
  return value;
}

function nullableStr(value: unknown, path: string): string | null {
  return value === null ? null : str(value, path);
}

function int(value: unknown, path: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    return bad(path, `expected an integer of at least ${min}`);
  }
  return value;
}

function finite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return bad(path, "expected a non-negative number");
  return value;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") return bad(path, "expected a boolean");
  return value;
}

function sha(value: unknown, path: string): string {
  if (!isSha256(value)) return bad(path, "expected 64 lowercase hex characters");
  return value;
}

function commit(value: unknown, path: string): string {
  if (typeof value !== "string" || !COMMIT.test(value)) return bad(path, "expected a 40-character lowercase hex commit");
  return value;
}

function archivePath(value: unknown, path: string): string {
  const text = str(value, path);
  if (!isArchivePath(text)) return bad(path, "expected a plain relative archive path");
  return text;
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    return bad(path, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function list<T>(value: unknown, path: string, item: (v: unknown, p: string) => T): T[] {
  if (!Array.isArray(value)) return bad(path, "expected an array");
  return value.map((v: unknown, i) => item(v, `${path}[${i}]`));
}

function strings(value: unknown, path: string): string[] {
  return list(value, path, (v, p) => str(v, p, false));
}

function readMutation(value: unknown, path: string): CertificateMutation {
  const o = obj(value, path, [
    "key", "displayId", "className", "method", "descriptor", "mutator", "line", "description", "before", "after", "killingTests",
  ]);
  return {
    key: sha(o["key"], `${path}.key`),
    displayId: str(o["displayId"], `${path}.displayId`),
    className: str(o["className"], `${path}.className`),
    method: str(o["method"], `${path}.method`),
    descriptor: str(o["descriptor"], `${path}.descriptor`),
    mutator: str(o["mutator"], `${path}.mutator`),
    line: int(o["line"], `${path}.line`),
    description: str(o["description"], `${path}.description`, false),
    before: str(o["before"], `${path}.before`),
    after: str(o["after"], `${path}.after`),
    killingTests: strings(o["killingTests"], `${path}.killingTests`),
  };
}

function readRun(value: unknown, path: string): TestRun {
  const o = obj(value, path, ["index", "testsRun", "failures", "errors", "skipped", "testNames", "durationMs"]);
  return {
    index: int(o["index"], `${path}.index`),
    testsRun: int(o["testsRun"], `${path}.testsRun`),
    failures: int(o["failures"], `${path}.failures`),
    errors: int(o["errors"], `${path}.errors`),
    skipped: int(o["skipped"], `${path}.skipped`),
    testNames: strings(o["testNames"], `${path}.testNames`),
    durationMs: int(o["durationMs"], `${path}.durationMs`),
  };
}

function readSuite(value: unknown, path: string): SuiteResult {
  const o = obj(value, path, ["testsRun", "failures", "errors", "skipped", "checks", "exitCode", "durationMs"]);
  return {
    testsRun: int(o["testsRun"], `${path}.testsRun`),
    failures: int(o["failures"], `${path}.failures`),
    errors: int(o["errors"], `${path}.errors`),
    skipped: int(o["skipped"], `${path}.skipped`),
    checks: strings(o["checks"], `${path}.checks`),
    exitCode: int(o["exitCode"], `${path}.exitCode`, Number.MIN_SAFE_INTEGER),
    durationMs: int(o["durationMs"], `${path}.durationMs`),
  };
}

function readQuote(value: unknown, path: string): CertificateQuote {
  const o = obj(value, path, [
    "sourceId", "sourceKind", "sourceLocation", "revision", "sourceSha256", "sourceArtifact", "quote", "location", "verified",
  ]);
  return {
    sourceId: str(o["sourceId"], `${path}.sourceId`),
    sourceKind: oneOf(o["sourceKind"], `${path}.sourceKind`, SOURCE_KINDS),
    sourceLocation: str(o["sourceLocation"], `${path}.sourceLocation`),
    revision: str(o["revision"], `${path}.revision`),
    sourceSha256: sha(o["sourceSha256"], `${path}.sourceSha256`),
    sourceArtifact: archivePath(o["sourceArtifact"], `${path}.sourceArtifact`),
    quote: str(o["quote"], `${path}.quote`),
    location: str(o["location"], `${path}.location`),
    verified: bool(o["verified"], `${path}.verified`),
  };
}

function readAssertion(value: unknown, path: string): CertificateAssertion {
  const o = obj(value, path, ["assertionId", "line", "code", "expected", "quotes", "explanation", "disposition"], ["unsourcedFacts"]);
  const base: CertificateAssertion = {
    assertionId: str(o["assertionId"], `${path}.assertionId`),
    line: int(o["line"], `${path}.line`),
    code: str(o["code"], `${path}.code`),
    expected: str(o["expected"], `${path}.expected`, false),
    quotes: list(o["quotes"], `${path}.quotes`, readQuote),
    explanation: str(o["explanation"], `${path}.explanation`),
    disposition: oneOf(o["disposition"], `${path}.disposition`, DISPOSITIONS),
  };
  if (!Object.hasOwn(o, "unsourcedFacts")) return base;
  return { ...base, unsourcedFacts: list(o["unsourcedFacts"], `${path}.unsourcedFacts`, (v, p) => str(v, p)) };
}

function readAudit(value: unknown, path: string): CertificateAudit {
  const o = obj(value, path, ["model", "label", "candidateSha256", "overall", "failClosedReason", "assertions"]);
  if (o["label"] !== "llm-judgement") bad(`${path}.label`, 'expected "llm-judgement"');
  return {
    model: str(o["model"], `${path}.model`),
    label: "llm-judgement",
    candidateSha256: sha(o["candidateSha256"], `${path}.candidateSha256`),
    overall: oneOf(o["overall"], `${path}.overall`, DISPOSITIONS),
    failClosedReason: nullableStr(o["failClosedReason"], `${path}.failClosedReason`),
    assertions: list(o["assertions"], `${path}.assertions`, readAssertion),
  };
}

function readVerifier(value: unknown, path: string): CertificateVerifier {
  const o = obj(
    value,
    path,
    ["imageId", "baseImageDigest", "dockerfileSha256", "jobSha256", "jdk", "maven", "pit", "junitPlugin", "mutators", "commands"],
    ["commonsTextVersion", "commonsLang3Version", "threads", "targetClasses", "targetTests"],
  );
  const commands = list(o["commands"], `${path}.commands`, (v, p) => str(v, p));
  if (commands.length === 0) bad(`${path}.commands`, "must not be empty");
  return {
    imageId: str(o["imageId"], `${path}.imageId`),
    baseImageDigest: str(o["baseImageDigest"], `${path}.baseImageDigest`),
    dockerfileSha256: sha(o["dockerfileSha256"], `${path}.dockerfileSha256`),
    jobSha256: sha(o["jobSha256"], `${path}.jobSha256`),
    jdk: str(o["jdk"], `${path}.jdk`),
    maven: str(o["maven"], `${path}.maven`),
    pit: str(o["pit"], `${path}.pit`),
    junitPlugin: str(o["junitPlugin"], `${path}.junitPlugin`),
    mutators: str(o["mutators"], `${path}.mutators`),
    commands,
    ...(Object.hasOwn(o, "commonsTextVersion") ? { commonsTextVersion: str(o["commonsTextVersion"], `${path}.commonsTextVersion`) } : {}),
    ...(Object.hasOwn(o, "commonsLang3Version") ? { commonsLang3Version: str(o["commonsLang3Version"], `${path}.commonsLang3Version`) } : {}),
    ...(Object.hasOwn(o, "threads") ? { threads: int(o["threads"], `${path}.threads`, 1) } : {}),
    ...(Object.hasOwn(o, "targetClasses") ? { targetClasses: list(o["targetClasses"], `${path}.targetClasses`, (v, p) => str(v, p)) } : {}),
    ...(Object.hasOwn(o, "targetTests") ? { targetTests: str(o["targetTests"], `${path}.targetTests`) } : {}),
  };
}

function readCost(value: unknown, path: string): CostSummary {
  const o = obj(value, path, ["agent", "calls", "unknownCalls", "knownUsd", "totalUsd"]);
  const totalUsd = o["totalUsd"] === null ? null : finite(o["totalUsd"], `${path}.totalUsd`);
  return {
    agent: oneOf(o["agent"], `${path}.agent`, AGENTS),
    calls: int(o["calls"], `${path}.calls`),
    unknownCalls: int(o["unknownCalls"], `${path}.unknownCalls`),
    knownUsd: finite(o["knownUsd"], `${path}.knownUsd`),
    totalUsd,
  };
}

function readArtifact(value: unknown, path: string): ArtifactRef {
  const o = obj(value, path, ["name", "path", "sha256"]);
  return { name: str(o["name"], `${path}.name`), path: archivePath(o["path"], `${path}.path`), sha256: sha(o["sha256"], `${path}.sha256`) };
}

function readTarget(value: unknown, path: string): CertificateBody["target"] {
  const o = obj(value, path, ["repository", "upstream", "baseCommit", "finalCandidateCommit", "productionTreeHash"]);
  return {
    repository: str(o["repository"], `${path}.repository`),
    upstream: str(o["upstream"], `${path}.upstream`),
    baseCommit: commit(o["baseCommit"], `${path}.baseCommit`),
    finalCandidateCommit: commit(o["finalCandidateCommit"], `${path}.finalCandidateCommit`),
    productionTreeHash: str(o["productionTreeHash"], `${path}.productionTreeHash`),
  };
}

/** The body fields that certificates made later carry; present only when the certificate has them. */
function readLaterFields(o: Record<string, unknown>, path: string): Pick<CertificateBody, "additionalKills" | "nonKillingTests" | "markdownRule"> {
  return {
    ...(Object.hasOwn(o, "markdownRule") ? { markdownRule: str(o["markdownRule"], `${path}.markdownRule`) } : {}),
    ...(Object.hasOwn(o, "additionalKills") ? { additionalKills: list(o["additionalKills"], `${path}.additionalKills`, readMutation) } : {}),
    ...(Object.hasOwn(o, "nonKillingTests") ? { nonKillingTests: strings(o["nonKillingTests"], `${path}.nonKillingTests`) } : {}),
  };
}

function readBody(value: unknown, path: string): CertificateBody {
  const o = obj(
    value,
    path,
    [
      "schema", "campaign", "item", "cluster", "target", "test", "patch", "verifier", "claimed", "remaining", "runs", "audit",
      "tirion", "costs", "artifacts",
    ],
    ["additionalKills", "nonKillingTests", "markdownRule"],
  );
  if (o["schema"] !== CERTIFICATE_SCHEMA) bad(`${path}.schema`, `expected ${CERTIFICATE_SCHEMA}`);
  const cluster = obj(o["cluster"], `${path}.cluster`, ["id", "className", "method", "descriptor"]);
  const test = obj(o["test"], `${path}.test`, ["path", "className", "sha256", "artifact"]);
  const patch = obj(o["patch"], `${path}.patch`, ["sha256", "artifact"]);
  const runs = obj(o["runs"], `${path}.runs`, ["original", "suite"]);
  const tirion = obj(o["tirion"], `${path}.tirion`, ["sessionId", "servedModels"]);
  return {
    schema: CERTIFICATE_SCHEMA,
    campaign: str(o["campaign"], `${path}.campaign`),
    item: str(o["item"], `${path}.item`),
    cluster: {
      id: str(cluster["id"], `${path}.cluster.id`),
      className: str(cluster["className"], `${path}.cluster.className`),
      method: str(cluster["method"], `${path}.cluster.method`),
      descriptor: str(cluster["descriptor"], `${path}.cluster.descriptor`),
    },
    target: readTarget(o["target"], `${path}.target`),
    test: {
      path: str(test["path"], `${path}.test.path`),
      className: str(test["className"], `${path}.test.className`),
      sha256: sha(test["sha256"], `${path}.test.sha256`),
      artifact: archivePath(test["artifact"], `${path}.test.artifact`),
    },
    patch: { sha256: sha(patch["sha256"], `${path}.patch.sha256`), artifact: archivePath(patch["artifact"], `${path}.patch.artifact`) },
    verifier: readVerifier(o["verifier"], `${path}.verifier`),
    claimed: list(o["claimed"], `${path}.claimed`, readMutation),
    remaining: list(o["remaining"], `${path}.remaining`, readMutation),
    ...readLaterFields(o, path),
    runs: {
      original: list(runs["original"], `${path}.runs.original`, readRun),
      suite: readSuite(runs["suite"], `${path}.runs.suite`),
    },
    audit: readAudit(o["audit"], `${path}.audit`),
    tirion: {
      sessionId: str(tirion["sessionId"], `${path}.tirion.sessionId`),
      servedModels: list(tirion["servedModels"], `${path}.tirion.servedModels`, (v, p) => str(v, p)),
    },
    costs: list(o["costs"], `${path}.costs`, readCost),
    artifacts: list(o["artifacts"], `${path}.artifacts`, readArtifact),
  };
}

function readExternal(value: unknown, path: string): ExternalRecord {
  if (isRecord(value) && value["state"] === "unavailable") {
    const o = obj(value, path, ["state", "reason"]);
    return { state: "unavailable", reason: str(o["reason"], `${path}.reason`) };
  }
  const o = obj(value, path, ["state", "sonarProject", "pullRequest", "analysis", "head", "status", "checkedAt", "url"]);
  if (o["state"] !== "recorded") bad(`${path}.state`, 'expected "recorded" or "unavailable"');
  return {
    state: "recorded",
    sonarProject: str(o["sonarProject"], `${path}.sonarProject`),
    pullRequest: int(o["pullRequest"], `${path}.pullRequest`, 1),
    analysis: nullableStr(o["analysis"], `${path}.analysis`),
    head: commit(o["head"], `${path}.head`),
    status: str(o["status"], `${path}.status`),
    checkedAt: str(o["checkedAt"], `${path}.checkedAt`),
    url: nullableStr(o["url"], `${path}.url`),
  };
}

/** Parses certificate.json. Unknown, missing or malformed fields are an error; nothing is defaulted. */
export function parseCertificate(input: unknown): ParseResult<CertificateFile> {
  try {
    const o = obj(input, "certificate", ["certificate_id", "provisional", "body", "external"]);
    return {
      ok: true,
      value: {
        certificate_id: sha(o["certificate_id"], "certificate.certificate_id"),
        provisional: bool(o["provisional"], "certificate.provisional"),
        body: readBody(o["body"], "certificate.body"),
        external: readExternal(o["external"], "certificate.external"),
      },
    };
  } catch (error) {
    if (error instanceof CertificateParseError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}
