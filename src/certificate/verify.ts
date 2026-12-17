/**
 * Independent verification of a Proof-of-Kill certificate directory. Three results that never stand in for each
 * other:
 *
 *   INTEGRITY   recompute certificate_id and every archived hash; check the quotes, the patch and the archived
 *               PIT evidence against the body. Needs only the files.
 *   REPRODUCED  rebuild at the pinned base, apply the archived patch, check production is untouched, rerun the
 *               original phase and PIT with and without the test, and compare OUTCOMES (never logs or times).
 *               Needs the {@link ReproducePort} (Docker and the verifier image behind it).
 *   EXTERNAL    show the recorded SonarQube result. It is never re-queried here, and it never decides the exit code.
 *
 * A hash match alone never yields REPRODUCED. No model call and no credential is involved.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareCodeUnits } from "../compare.js";
import { redactSecrets } from "../env.js";
import { isRecord } from "../json.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { parseAuditVerdict, type AuditVerdict } from "../contracts.js";
import { parseMutationsXml, pitReportProblem } from "../pit/parse.js";
import {
  ARTIFACT_PATHS,
  BASELINE_CLASS_SCHEMA,
  CERTIFICATE_FILE,
  CERTIFICATE_MARKDOWN,
  ORIGINAL_RUN_COUNT,
  certificateIdOf,
  inspectPatch,
  isProvisional,
  isTestSourcePath,
  parseCertificate,
  patchProblems,
  sha256Of,
  sourceContainsQuote,
  type CertificateAssertion,
  type CertificateFile,
  type CertificateMutation,
} from "./certificate.js";
import { canonicalize } from "./jcs.js";
import {
  ReproduceInfrastructureError,
  type ReproduceObservation,
  type ReproducePort,
  type ReproduceRequest,
} from "./reproduce-port.js";

export type ResultStatus = "PASS" | "FAIL" | "NOT RUN" | "UNAVAILABLE";

export interface SectionResult {
  readonly status: ResultStatus;
  readonly lines: readonly string[];
}

export interface VerificationReport {
  readonly certificateId: string | null;
  readonly provisional: boolean | null;
  readonly integrity: SectionResult;
  readonly reproduced: SectionResult;
  readonly external: SectionResult;
  /** 0 only when INTEGRITY and REPRODUCED passed (INTEGRITY alone with `integrityOnly`). */
  readonly exitCode: 0 | 1;
}

export interface VerifyOptions {
  readonly integrityOnly: boolean;
  readonly port: ReproducePort | null;
  /** Empty directory handed to the port. Required unless `integrityOnly`. */
  readonly workDir: string | null;
  /** A local clone of the target to reuse, or null for a fresh clone. */
  readonly existingClone: string | null;
}

const MAX_FILE_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Locating a certificate
// ---------------------------------------------------------------------------------------------

/**
 * Resolves a certificate directory NAME (never a free path) inside the work root, then inside the repository's
 * certificates/ folder. Returns the first directory that holds certificate.json, or null.
 */
export function findCertificateDir(name: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    const candidate = resolveInWorkspace(root, name);
    if (existsSync(join(candidate, CERTIFICATE_FILE))) {
      return candidate;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Archive access
// ---------------------------------------------------------------------------------------------

type ReadResult = { readonly ok: true; readonly data: Buffer } | { readonly ok: false; readonly error: string };

/** Reads one archived file; links, directories and oversized files are refused. */
function readArchiveFile(certDir: string, path: string): ReadResult {
  try {
    const full = resolveInWorkspace(certDir, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined) return { ok: false, error: `${path}: file is missing` };
    if (!stat.isFile()) return { ok: false, error: `${path}: not a regular file` };
    if (stat.size > MAX_FILE_BYTES) return { ok: false, error: `${path}: larger than ${MAX_FILE_BYTES} bytes` };
    return { ok: true, data: readFileSync(full) };
  } catch (error) {
    return { ok: false, error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Every file below `dir` as archive paths; anything that is not a plain file or directory is reported. */
function listArchive(certDir: string, dir: string, problems: string[]): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(certDir, ...dir.split("/")), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...listArchive(certDir, path, problems));
    } else if (entry.isFile()) {
      found.push(path);
    } else {
      problems.push(`${path}: not a plain file or directory`);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// INTEGRITY
// ---------------------------------------------------------------------------------------------

interface IntegrityContext {
  readonly certDir: string;
  readonly doc: CertificateFile;
  readonly problems: string[];
  readonly confirmed: string[];
  readonly files: Map<string, Buffer>;
}

function fail(ctx: IntegrityContext, message: string): void {
  ctx.problems.push(message);
}

function checkIdentity(ctx: IntegrityContext): void {
  try {
    const recomputed = certificateIdOf(ctx.doc.body);
    if (recomputed === ctx.doc.certificate_id) {
      ctx.confirmed.push(`certificate_id ${recomputed} equals sha256(JCS(body))`);
    } else {
      fail(ctx, `certificate_id is ${ctx.doc.certificate_id} but the body hashes to ${recomputed}: a body field was changed`);
    }
  } catch (error) {
    fail(ctx, `the body has no canonical form: ${error instanceof Error ? error.message : String(error)}`);
  }
  const expected = isProvisional(ctx.doc.body, ctx.doc.external);
  if (expected !== ctx.doc.provisional) {
    fail(ctx, `provisional is ${ctx.doc.provisional} but the external block makes it ${expected}`);
  }
}

function checkListedArtifacts(ctx: IntegrityContext): void {
  const seen = new Set<string>();
  for (const artifact of ctx.doc.body.artifacts) {
    if (seen.has(artifact.path)) {
      fail(ctx, `${artifact.path}: listed twice`);
      continue;
    }
    seen.add(artifact.path);
    const read = readArchiveFile(ctx.certDir, artifact.path);
    if (!read.ok) {
      fail(ctx, `artifact ${read.error}`);
      continue;
    }
    ctx.files.set(artifact.path, read.data);
    const actual = sha256Of(read.data);
    if (actual !== artifact.sha256) {
      fail(ctx, `${artifact.path}: sha256 is ${actual}, the certificate says ${artifact.sha256}: the file was changed`);
    }
  }
  if (ctx.problems.length === 0) {
    ctx.confirmed.push(`${seen.size} archived artifact(s) match their recorded sha256`);
  }
}

function checkUnlistedFiles(ctx: IntegrityContext): void {
  const listed = new Set(ctx.doc.body.artifacts.map((a) => a.path));
  const walkProblems: string[] = [];
  const topLevel = new Set([CERTIFICATE_FILE, CERTIFICATE_MARKDOWN, "artifacts"]);
  for (const entry of readdirSync(ctx.certDir)) {
    if (!topLevel.has(entry)) fail(ctx, `${entry}: unexpected file beside certificate.json`);
  }
  if (existsSync(join(ctx.certDir, "artifacts"))) {
    for (const path of listArchive(ctx.certDir, "artifacts", walkProblems)) {
      if (!listed.has(path)) fail(ctx, `${path}: file is in the archive but not in the certificate's artifact list`);
    }
  }
  walkProblems.forEach((p) => fail(ctx, p));
}

function artifactSha(ctx: IntegrityContext, path: string): string | null {
  return ctx.doc.body.artifacts.find((a) => a.path === path)?.sha256 ?? null;
}

function checkBindings(ctx: IntegrityContext): void {
  const { body } = ctx.doc;
  const bindings: ReadonlyArray<readonly [string, string, string, string]> = [
    ["test", body.test.artifact, ARTIFACT_PATHS.test, body.test.sha256],
    ["patch", body.patch.artifact, ARTIFACT_PATHS.patch, body.patch.sha256],
    ["Dockerfile", ARTIFACT_PATHS.dockerfile, ARTIFACT_PATHS.dockerfile, body.verifier.dockerfileSha256],
    ["job script", ARTIFACT_PATHS.job, ARTIFACT_PATHS.job, body.verifier.jobSha256],
  ];
  for (const [label, path, expectedPath, sha] of bindings) {
    if (path !== expectedPath) fail(ctx, `${label}: archived at ${path}, expected ${expectedPath}`);
    else if (artifactSha(ctx, path) !== sha) fail(ctx, `${label}: the body hash differs from the archived ${path}`);
  }
  for (const required of [ARTIFACT_PATHS.audit, ARTIFACT_PATHS.baseline, ARTIFACT_PATHS.pitXml]) {
    if (artifactSha(ctx, required) === null) fail(ctx, `${required}: required artifact is not listed`);
  }
  if (!ctx.doc.body.artifacts.some((a) => a.path.startsWith(`${ARTIFACT_PATHS.surefireDir}/`))) {
    fail(ctx, "no surefire summary is archived");
  }
  if (!isTestSourcePath(body.test.path)) fail(ctx, `test path ${body.test.path} is not a .java file under src/test/java/`);
}

function text(ctx: IntegrityContext, path: string): string | null {
  return ctx.files.get(path)?.toString("utf8") ?? null;
}

function checkPatchFile(ctx: IntegrityContext): void {
  const patch = text(ctx, ARTIFACT_PATHS.patch);
  const test = text(ctx, ARTIFACT_PATHS.test);
  if (patch === null || test === null) return;
  const problems = patchProblems(patch, ctx.doc.body.test.path);
  problems.forEach((p) => fail(ctx, `patch: ${p}`));
  const only = inspectPatch(patch).files[0];
  if (only?.newContent !== undefined && only.newContent !== null && only.newContent !== test) {
    fail(ctx, "patch: the file it creates differs from the archived test");
  }
  if (problems.length === 0) {
    ctx.confirmed.push(`the patch changes exactly one file, ${ctx.doc.body.test.path}`);
  }
}

/** Checks one audited assertion and its quotes; returns how many quotes it checked. */
function checkAssertionQuotes(ctx: IntegrityContext, assertion: CertificateAssertion): number {
  if (assertion.disposition !== "SUPPORTED") fail(ctx, `audit: assertion ${assertion.assertionId} is ${assertion.disposition}`);
  if ((assertion.unsourcedFacts ?? []).length > 0) fail(ctx, `audit: assertion ${assertion.assertionId} depends on facts no source states`);
  if (assertion.quotes.length === 0) fail(ctx, `audit: assertion ${assertion.assertionId} cites no source`);
  for (const q of assertion.quotes) {
    const source = text(ctx, q.sourceArtifact);
    if (source === null) fail(ctx, `audit: assertion ${assertion.assertionId}: source ${q.sourceArtifact} is not archived`);
    else if (artifactSha(ctx, q.sourceArtifact) !== q.sourceSha256) fail(ctx, `audit: source ${q.sourceArtifact} does not have the recorded sha256`);
    else if (!sourceContainsQuote(source, q.quote)) fail(ctx, `audit: assertion ${assertion.assertionId}: the quote is not in archived source ${q.sourceArtifact} (forged or altered quote)`);
    if (!q.verified) fail(ctx, `audit: assertion ${assertion.assertionId}: a quote is marked unverified`);
  }
  return assertion.quotes.length;
}

function checkQuotes(ctx: IntegrityContext): void {
  const { audit } = ctx.doc.body;
  let checked = 0;
  if (audit.candidateSha256 !== ctx.doc.body.test.sha256) fail(ctx, "audit: covers a different test revision than the certificate");
  if (audit.overall !== "SUPPORTED" || audit.failClosedReason !== null) fail(ctx, `audit: overall is ${audit.overall}, not SUPPORTED`);
  if (audit.assertions.length === 0) fail(ctx, "audit: no assertion is covered");
  for (const assertion of audit.assertions) {
    checked += checkAssertionQuotes(ctx, assertion);
  }
  if (checked > 0) ctx.confirmed.push(`${checked} audit quote(s) checked against archived sources (existence only; support is a model judgement)`);
}

function checkAuditFile(ctx: IntegrityContext): void {
  const raw = text(ctx, ARTIFACT_PATHS.audit);
  if (raw === null) return;
  const parsed = parseAuditJson(raw);
  if (typeof parsed === "string") {
    fail(ctx, `audit.json: ${parsed}`);
    return;
  }
  const { audit } = ctx.doc.body;
  const same =
    parsed.model === audit.model &&
    parsed.candidateSha256 === audit.candidateSha256 &&
    parsed.overall === audit.overall &&
    canonicalize(parsed.assertions.map((a) => [a.assertionId, a.disposition, a.expected, a.code, a.unsourcedFacts])) ===
      canonicalize(audit.assertions.map((a) => [a.assertionId, a.disposition, a.expected, a.code, a.unsourcedFacts ?? []]));
  if (!same) fail(ctx, "audit.json differs from the audit recorded in the body");
}

function parseAuditJson(raw: string): AuditVerdict | string {
  try {
    const result = parseAuditVerdict(JSON.parse(raw));
    return result.ok ? result.value : result.error;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort(compareCodeUnits);
  const right = [...new Set(b)].sort(compareCodeUnits);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

/** Every mutation the body states: claimed, remaining and (in later certificates) the additional kills. */
function allMutations(body: CertificateFile["body"]): CertificateMutation[] {
  return [...body.claimed, ...body.remaining, ...(body.additionalKills ?? [])];
}

function checkMutationClaims(ctx: IntegrityContext): void {
  const { body } = ctx.doc;
  const all = allMutations(body);
  if (body.claimed.length === 0) fail(ctx, "no mutation is claimed");
  if (new Set(all.map((m) => m.key)).size !== all.length) fail(ctx, "a mutation key appears twice");
  for (const m of [...body.claimed, ...body.remaining]) {
    if (m.className !== body.cluster.className || m.method !== body.cluster.method || m.descriptor !== body.cluster.descriptor) {
      fail(ctx, `mutation ${m.displayId}: does not belong to the certificate's cluster`);
    }
  }
  checkAdditionalKills(ctx, body);
  checkClaimedKills(ctx, body);
}

function checkAdditionalKills(ctx: IntegrityContext, body: CertificateFile["body"]): void {
  for (const m of body.additionalKills ?? []) {
    if (m.className !== body.cluster.className) fail(ctx, `additional kill ${m.displayId}: is not a mutation of ${body.cluster.className}`);
    if (m.before !== "SURVIVED" && m.before !== "NO_COVERAGE") fail(ctx, `additional kill ${m.displayId}: was ${m.before} before, not a survivor`);
  }
}

function checkClaimedKills(ctx: IntegrityContext, body: CertificateFile["body"]): void {
  for (const m of [...body.claimed, ...(body.additionalKills ?? [])]) {
    if (m.after !== "KILLED") fail(ctx, `mutation ${m.displayId}: claimed but its final status is ${m.after}`);
    if (!m.killingTests.some((t) => t.includes(body.test.className))) {
      fail(ctx, `mutation ${m.displayId}: no killing test belongs to ${body.test.className}`);
    }
  }
}

function checkPitArchive(ctx: IntegrityContext): void {
  const xml = text(ctx, ARTIFACT_PATHS.pitXml);
  if (xml === null) return;
  const { body } = ctx.doc;
  try {
    const report = parseMutationsXml(xml);
    const incomplete = pitReportProblem(report);
    if (incomplete !== null) fail(ctx, `verification PIT report is unusable: ${incomplete}`);
    const byKey = new Map(report.mutations.map((m) => [m.key, m]));
    for (const m of allMutations(body)) {
      const found = byKey.get(m.key);
      if (found === undefined) fail(ctx, `verification PIT report lacks mutation ${m.displayId}`);
      else if (found.status !== m.after || !sameStrings(found.killingTests, m.killingTests)) {
        fail(ctx, `verification PIT report disagrees with the body for mutation ${m.displayId}`);
      }
    }
  } catch (error) {
    fail(ctx, `verification PIT report is unusable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkBaselineArchive(ctx: IntegrityContext): void {
  const raw = text(ctx, ARTIFACT_PATHS.baseline);
  if (raw === null) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    const entries = isRecord(parsed) && parsed["schema"] === BASELINE_CLASS_SCHEMA && Array.isArray(parsed["entries"]) ? parsed["entries"] : null;
    if (entries === null) {
      fail(ctx, "baseline-class.json has an unexpected shape");
      return;
    }
    const status = new Map<string, unknown>();
    for (const e of entries as unknown[]) {
      if (isRecord(e)) status.set(String(e["key"]), e["status"]);
    }
    for (const m of allMutations(ctx.doc.body)) {
      if (status.get(m.key) !== m.before) fail(ctx, `baseline-class.json does not show mutation ${m.displayId} as ${m.before}`);
    }
  } catch (error) {
    fail(ctx, `baseline-class.json is unusable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkRunCounts(ctx: IntegrityContext): void {
  const { runs } = ctx.doc.body;
  if (runs.original.length !== ORIGINAL_RUN_COUNT) fail(ctx, `expected ${ORIGINAL_RUN_COUNT} original runs, found ${runs.original.length}`);
  for (const r of runs.original) {
    if (r.testsRun === 0 || r.failures !== 0 || r.errors !== 0 || r.skipped !== 0) fail(ctx, `original run ${r.index} is not a clean pass`);
  }
  const s = runs.suite;
  if (s.exitCode !== 0 || s.testsRun === 0 || s.failures !== 0 || s.errors !== 0) fail(ctx, "the recorded full suite did not pass");
}

/** Reads certificate.json. Returns the parsed document or the reason it cannot be used. */
export function loadCertificate(certDir: string): CertificateFile | string {
  const read = readArchiveFile(certDir, CERTIFICATE_FILE);
  if (!read.ok) return read.error;
  try {
    const parsed = parseCertificate(JSON.parse(read.data.toString("utf8")));
    return parsed.ok ? parsed.value : parsed.error;
  } catch (error) {
    return `certificate.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The INTEGRITY check: every statement that can be checked from the files alone. */
export function verifyIntegrity(certDir: string, doc: CertificateFile): SectionResult {
  const ctx: IntegrityContext = { certDir, doc, problems: [], confirmed: [], files: new Map() };
  checkIdentity(ctx);
  checkListedArtifacts(ctx);
  checkUnlistedFiles(ctx);
  checkBindings(ctx);
  checkPatchFile(ctx);
  checkQuotes(ctx);
  checkAuditFile(ctx);
  checkMutationClaims(ctx);
  checkPitArchive(ctx);
  checkBaselineArchive(ctx);
  checkRunCounts(ctx);
  if (ctx.problems.length > 0) {
    return { status: "FAIL", lines: ctx.problems.map((p) => `MISMATCH ${p}`) };
  }
  return { status: "PASS", lines: ctx.confirmed };
}

// ---------------------------------------------------------------------------------------------
// REPRODUCED
// ---------------------------------------------------------------------------------------------

function clean(counts: { testsRun: number; failures: number; errors: number; skipped: number }): boolean {
  return counts.testsRun > 0 && counts.failures === 0 && counts.errors === 0 && counts.skipped === 0;
}

function compareEnvironment(doc: CertificateFile, obs: ReproduceObservation): string[] {
  const { body } = doc;
  const problems: string[] = [];
  if (obs.productionTreeHash !== body.target.productionTreeHash) {
    problems.push(`production tree after the patch is ${obs.productionTreeHash}, the certificate says ${body.target.productionTreeHash}`);
  }
  if (obs.changedFiles.length !== 1 || obs.changedFiles[0] !== body.test.path) {
    problems.push(`the patch changed [${obs.changedFiles.join(", ")}], expected only ${body.test.path}`);
  }
  if (obs.patchedTestSha256 !== body.test.sha256) problems.push("the patched test file does not have the recorded sha256");
  if (!obs.imageRebuilt && obs.imageId !== body.verifier.imageId) {
    problems.push(`verifier image is ${obs.imageId}, the certificate says ${body.verifier.imageId}`);
  }
  return problems;
}

function compareOriginal(doc: CertificateFile, obs: ReproduceObservation): string[] {
  const recorded = doc.body.runs.original[0];
  const problems: string[] = [];
  if (!clean(obs.original)) problems.push("the original phase did not pass cleanly (failures, errors, skips or no tests)");
  if (recorded !== undefined && obs.original.testsRun !== recorded.testsRun) {
    problems.push(`original phase ran ${obs.original.testsRun} tests, the certificate says ${recorded.testsRun}`);
  }
  const names = new Set(obs.original.testNames);
  for (const name of recorded?.testNames ?? []) {
    if (!names.has(name)) problems.push(`original phase did not run recorded test ${name}`);
  }
  return problems;
}

function indexObserved(list: ReproduceObservation["pitWithTest"]): Map<string, ReproduceObservation["pitWithTest"][number]> {
  return new Map(list.map((m) => [m.key, m]));
}

function compareClaimed(m: CertificateMutation, className: string, obs: ReproduceObservation["pitWithTest"][number] | undefined): string[] {
  if (obs === undefined) return [`mutation ${m.displayId} is missing from the PIT run with the test`];
  const problems: string[] = [];
  if (obs.status !== "KILLED") problems.push(`mutation ${m.displayId} is ${obs.status} with the test, not KILLED`);
  if (!obs.killingTests.some((t) => t.includes(className))) problems.push(`mutation ${m.displayId}: the new test is not among its killing tests`);
  for (const test of m.killingTests) {
    if (!obs.killingTests.includes(test)) problems.push(`mutation ${m.displayId}: recorded killing test ${test} did not kill it`);
  }
  return problems;
}

function comparePit(doc: CertificateFile, obs: ReproduceObservation): string[] {
  const { body } = doc;
  const without = indexObserved(obs.pitWithoutTest);
  const withTest = indexObserved(obs.pitWithTest);
  const problems: string[] = [];
  for (const m of allMutations(body)) {
    const before = without.get(m.key);
    if (before === undefined) problems.push(`mutation ${m.displayId} is missing from the PIT run without the test`);
    else if (before.status !== m.before) problems.push(`mutation ${m.displayId} is ${before.status} without the test, the certificate says ${m.before}`);
  }
  for (const m of [...body.claimed, ...(body.additionalKills ?? [])]) {
    problems.push(...compareClaimed(m, body.test.className, withTest.get(m.key)));
  }
  for (const m of body.remaining) {
    const after = withTest.get(m.key);
    if (after === undefined) problems.push(`mutation ${m.displayId} is missing from the PIT run with the test`);
    else if (after.status !== m.after) problems.push(`mutation ${m.displayId} is ${after.status} with the test, the certificate says ${m.after}`);
  }
  return problems;
}

/** Compares what a reproduction OBSERVED with the certificate. Returns every difference; empty means reproduced. */
export function compareObservation(doc: CertificateFile, obs: ReproduceObservation): string[] {
  return [...compareEnvironment(doc, obs), ...compareOriginal(doc, obs), ...comparePit(doc, obs)];
}

function buildRequest(certDir: string, doc: CertificateFile, options: VerifyOptions, workDir: string): ReproduceRequest {
  const { body } = doc;
  const archived = (path: string): string => resolveInWorkspace(certDir, path);
  return {
    workDir,
    target: { repository: body.target.repository, baseCommit: body.target.baseCommit, existingClone: options.existingClone },
    patchPath: archived(body.patch.artifact),
    testPath: body.test.path,
    targetClass: body.cluster.className,
    testClassName: body.test.className,
    verifier: {
      dockerfilePath: archived(ARTIFACT_PATHS.dockerfile),
      jobScriptPath: archived(ARTIFACT_PATHS.job),
      imageId: body.verifier.imageId,
      baseImageDigest: body.verifier.baseImageDigest,
    },
    mutators: body.verifier.mutators,
    commands: body.verifier.commands,
    mutations: allMutations(body).map((m) => ({
      key: m.key,
      className: m.className,
      method: m.method,
      descriptor: m.descriptor,
      mutator: m.mutator,
    })),
  };
}

async function verifyReproduced(certDir: string, doc: CertificateFile, options: VerifyOptions): Promise<SectionResult> {
  if (options.port === null || options.workDir === null) {
    return {
      status: "UNAVAILABLE",
      lines: ["no reproduction adapter or work directory is available, so nothing was rebuilt or rerun (a hash match is not a reproduction)"],
    };
  }
  try {
    const observation = await options.port.reproduce(buildRequest(certDir, doc, options, options.workDir));
    const differences = compareObservation(doc, observation);
    if (differences.length > 0) {
      return { status: "FAIL", lines: differences.map((d) => `MISMATCH ${d}`) };
    }
    return {
      status: "PASS",
      lines: [
        `production tree ${observation.productionTreeHash} unchanged by the patch; only ${doc.body.test.path} changed`,
        `original phase passed: ${observation.original.testsRun} test(s), no failure, error or skip`,
        `${doc.body.claimed.length} claimed and ${(doc.body.additionalKills ?? []).length} additional mutation(s) KILLED by the new test; ${doc.body.cluster.className} baseline statuses reproduced`,
        observation.imageRebuilt ? "verifier image was rebuilt from the archived Dockerfile (its id may differ from the recorded one)" : `verifier image ${observation.imageId} reused`,
      ],
    };
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (error instanceof ReproduceInfrastructureError) {
      return {
        status: "UNAVAILABLE",
        lines: [`could not run: ${message}`, "nothing was reproduced and nothing was contradicted; fix the environment and run it again"],
      };
    }
    return { status: "FAIL", lines: [`reproduction failed: ${message}`] };
  }
}

// ---------------------------------------------------------------------------------------------
// EXTERNAL
// ---------------------------------------------------------------------------------------------

/** Shows the recorded external result. It is read from the file, never re-queried, and not authenticated by the id. */
export function describeExternal(doc: CertificateFile): SectionResult {
  const { external, body } = doc;
  if (external.state === "unavailable") {
    return { status: "UNAVAILABLE", lines: [`external verification is unavailable: ${external.reason}`, "re-queried: no"] };
  }
  const matches = external.head === body.target.finalCandidateCommit;
  const passing = external.status === "OK";
  const link = external.url === null ? "" : `, ${external.url}`;
  const lines = [
    `SonarQube project ${external.sonarProject}, pull request ${external.pullRequest}, analysis ${external.analysis ?? "n/a"}`,
    `analysed head ${external.head}: ${matches ? "matches" : "DOES NOT MATCH"} the final candidate commit ${body.target.finalCandidateCommit}`,
    `quality gate status ${external.status}, recorded ${external.checkedAt}${link}`,
    "re-queried: no (this command needs no credentials); the recorded text is not covered by certificate_id",
  ];
  return { status: matches && passing ? "PASS" : "FAIL", lines };
}

// ---------------------------------------------------------------------------------------------
// Entry point and rendering
// ---------------------------------------------------------------------------------------------

function notRun(reason: string): SectionResult {
  return { status: "NOT RUN", lines: [reason] };
}

/** Runs the three checks. REPRODUCED needs the port; `integrityOnly` skips it and is the only way to exit 0 without it. */
export async function verifyCertificate(certDir: string, options: VerifyOptions): Promise<VerificationReport> {
  const doc = loadCertificate(certDir);
  if (typeof doc === "string") {
    return {
      certificateId: null,
      provisional: null,
      integrity: { status: "FAIL", lines: [`MISMATCH ${doc}`] },
      reproduced: notRun("not run: the certificate cannot be read"),
      external: notRun("not run: the certificate cannot be read"),
      exitCode: 1,
    };
  }
  const integrity = verifyIntegrity(certDir, doc);
  const external = describeExternal(doc);
  let reproduced: SectionResult;
  if (integrity.status !== "PASS") {
    reproduced = notRun("not run: INTEGRITY failed, so the archive is not trusted as input");
  } else if (options.integrityOnly) {
    reproduced = notRun("not run: --integrity-only");
  } else {
    reproduced = await verifyReproduced(certDir, doc, options);
  }
  const passed = integrity.status === "PASS" && (options.integrityOnly || reproduced.status === "PASS");
  return {
    certificateId: doc.certificate_id,
    provisional: doc.provisional,
    integrity,
    reproduced,
    external,
    exitCode: passed ? 0 : 1,
  };
}

function section(name: string, result: SectionResult): string[] {
  return [`${name.padEnd(11)} ${result.status}`, ...result.lines.map((l) => `  - ${l}`)];
}

/** The text the command prints. */
export function formatReport(report: VerificationReport): string {
  let header = "Certificate: unreadable";
  if (report.certificateId !== null) {
    const kind = report.provisional === true ? "PROVISIONAL" : "final";
    header = `Certificate ${report.certificateId} (${kind})`;
  }
  return [
    header,
    ...section("INTEGRITY", report.integrity),
    ...section("REPRODUCED", report.reproduced),
    ...section("EXTERNAL", report.external),
    `Exit code ${report.exitCode}`,
    "",
  ].join("\n");
}
