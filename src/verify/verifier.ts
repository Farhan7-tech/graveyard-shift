/**
 * The isolated verifier: assembles the source tar (base tree plus the one candidate file), checks the policy,
 * then runs the original, suite and PIT phases, each in a fresh container, and turns the results into a
 * `VerifyVerdict`. Everything fails closed: a missing, malformed or ambiguous result is a rejection, and an
 * infrastructure problem (Docker, timeout, broken output) is a separate result type, never a test failure.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { compareCodeUnits } from "../compare.js";
import type {
  ArtifactRef,
  Candidate,
  Cluster,
  MutationOutcome,
  PolicyFinding,
  SuiteResult,
  TestRun,
  VerifyStage,
  VerifyVerdict,
} from "../contracts.js";
import { redactSecrets } from "../env.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { shortId } from "../pit/identity.js";
import { parseMutationsXml, PitParseError, type PitMutation } from "../pit/parse.js";
import { gitExecutable } from "../tools/executables.js";
import { checkCandidate, type BaseTreeView, type PolicyReport, type TestMethodInfo } from "./candidate-policy.js";
import { killingMethodName } from "./killing-test.js";
import {
  fileOf,
  filesUnder,
  readTar,
  SOURCE_TAR_LIMITS,
  stepOf,
  TarError,
  writeTar,
  type InfrastructureReason,
  type PhaseCompleted,
  type PhaseName,
  type PhaseResult,
  type RunPhaseInput,
  type TarEntry,
  type TarInputEntry,
} from "./docker.js";

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

export interface VerifierGit {
  /** A tar of the tree at `commit` (no extension headers, so the strict reader accepts it). */
  archive(commit: string): Promise<Uint8Array>;
  /** The git tree id of the directory `path` at `commit`. */
  tree(commit: string, path: string): Promise<string>;
}

export interface VerifierDeps {
  readonly git: VerifierGit;
  readonly runPhase: (input: RunPhaseInput) => Promise<PhaseResult>;
  /** Milliseconds clock. */
  readonly now: () => number;
}

export interface BaselineData {
  /** All mutations of the baseline PIT run. */
  readonly mutations: readonly PitMutation[];
  /** Tests run by the target's own suite at the base commit. */
  readonly testCount: number;
}

export interface VerifyTimeouts {
  readonly originalMs: number;
  readonly suiteMs: number;
  readonly pitMs: number;
}

export const DEFAULT_TIMEOUTS: VerifyTimeouts = {
  originalMs: 15 * 60 * 1000,
  suiteMs: 30 * 60 * 1000,
  pitMs: 30 * 60 * 1000,
};

export interface VerifyInput {
  readonly candidate: Candidate;
  readonly cluster: Cluster;
  /** Image id or tag the phases run in; recorded in the verdict. */
  readonly imageId: string;
  readonly baseline: BaselineData;
  /** Directory that receives source.tar, the candidate and every phase's output. */
  readonly outDir: string;
  readonly timeouts?: Partial<VerifyTimeouts>;
}

export interface VerifyDurations {
  readonly assembleMs: number;
  readonly policyMs: number;
  readonly originalMs: number;
  readonly suiteMs: number;
  readonly pitMs: number;
  readonly totalMs: number;
}

export interface VerdictResult {
  readonly kind: "verdict";
  readonly verdict: VerifyVerdict;
  readonly durations: VerifyDurations;
}

export type VerifierFailureReason = InfrastructureReason | "git-error" | "base-tree-mismatch" | "assembly-mismatch";

/** Something other than the candidate went wrong. Retry or investigate; do not tell the Writer. */
export interface InfrastructureResult {
  readonly kind: "infrastructure";
  readonly stage: VerifyStage;
  readonly reason: VerifierFailureReason;
  readonly message: string;
  readonly durations: VerifyDurations;
}

export type VerifyResult = VerdictResult | InfrastructureResult;

/** The goals the suite phase runs after the build; recorded as `SuiteResult.checks`. */
export const SUITE_CHECKS: readonly string[] = ["verify", "apache-rat:check", "checkstyle:check", "pmd:check", "spotbugs:check"];

class InfrastructureError extends Error {
  constructor(
    readonly stage: VerifyStage,
    readonly reason: VerifierFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "InfrastructureError";
  }
}

/**
 * A phase that hung, ran out of memory or flooded its output. The same phase passes on the baseline without the new
 * test, so the new test is the cause: this is a rejection with feedback for the Writer, not an infrastructure error.
 */
class PhaseRejection extends Error {
  constructor(
    readonly stage: VerifyStage,
    message: string,
  ) {
    super(message);
    this.name = "PhaseRejection";
  }
}

// ---------------------------------------------------------------------------------------------
// Git tree hash of a directory held in a tar
// ---------------------------------------------------------------------------------------------

interface TreeFile {
  readonly path: string;
  readonly executable: boolean;
  readonly data: Buffer;
}

/** Runs git with `input` on its standard input and returns its standard output. Rejects on a non-zero exit. */
function gitWithInput(args: readonly string[], input: Buffer | string, options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitExecutable(), [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0" },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(out).toString("utf8"));
      } else {
        reject(new Error(`git ${args.join(" ")} exited with ${String(code)}: ${Buffer.concat(err).toString("utf8").trim().slice(0, 300)}`));
      }
    });
    child.stdin.end(input);
  });
}

/**
 * Lets git itself compute the tree id: the files go into a scratch bare repository (hooks off, no line-ending or
 * other content filters), into a temporary index, and `write-tree` names the tree.
 */
async function gitTreeId(scratch: string, files: readonly TreeFile[]): Promise<string> {
  const gitDir = join(scratch, "repo.git");
  const hooks = join(scratch, "hooks");
  const blobs = join(scratch, "blobs");
  mkdirSync(hooks);
  mkdirSync(blobs);
  const settings = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", `core.hooksPath=${hooks}`];
  await gitWithInput([...settings, "init", "--bare", "--quiet", gitDir], "", {});
  const inRepo = [...settings, `--git-dir=${gitDir}`];
  files.forEach((file, index) => writeFileSync(join(blobs, String(index)), file.data));
  const names = files.map((_file, index) => String(index));
  const listed = files.length === 0 ? "" : await gitWithInput([...inRepo, "hash-object", "-w", "--no-filters", "--stdin-paths"], `${names.join("\n")}\n`, { cwd: blobs });
  const ids = listed.split("\n").filter((line) => line !== "");
  if (ids.length !== files.length) {
    throw new Error(`git hashed ${ids.length} blobs for ${files.length} files`);
  }
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  const records = files.map((file, index) => `${file.executable ? "100755" : "100644"} ${ids[index] ?? ""}\t${file.path}\0`);
  await gitWithInput([...inRepo, "update-index", "--add", "-z", "--index-info"], records.join(""), { env });
  return (await gitWithInput([...inRepo, "write-tree"], "", { env })).trim();
}

/** The git tree id of `prefix` (default src/main), computed by git from the same files. */
export async function directoryTreeHash(entries: readonly TarEntry[], prefix = "src/main"): Promise<string> {
  const lead = `${prefix}/`;
  const files: TreeFile[] = entries
    .filter((entry) => entry.type === "file" && entry.path.startsWith(lead))
    .map((entry) => ({ path: entry.path.slice(lead.length), executable: (entry.mode & 0o111) !== 0, data: entry.data }));
  const scratch = mkdtempSync(join(tmpdir(), "gs-tree-"));
  try {
    return await gitTreeId(scratch, files);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function fileDigests(entries: readonly TarEntry[]): Map<string, string> {
  const digests = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === "file") {
      const executable = (entry.mode & 0o111) !== 0 ? "x" : "-";
      digests.set(entry.path, `${executable}${createHash("sha256").update(entry.data).digest("hex")}`);
    }
  }
  return digests;
}

/** Paths of files that were added, removed or changed between two trees, sorted. */
export function changedFiles(before: readonly TarEntry[], after: readonly TarEntry[]): string[] {
  const left = fileDigests(before);
  const right = fileDigests(after);
  const paths = new Set([...left.keys(), ...right.keys()]);
  return [...paths].filter((path) => left.get(path) !== right.get(path)).sort(compareCodeUnits);
}

// ---------------------------------------------------------------------------------------------
// Surefire reports
// ---------------------------------------------------------------------------------------------

class OutputError extends Error {}

export interface SurefireCase {
  readonly name: string;
  readonly className: string;
  readonly outcome: "passed" | "failed" | "error" | "skipped";
  readonly message: string;
}

export interface SurefireReport {
  readonly suite: string;
  readonly tests: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly cases: readonly SurefireCase[];
}

const SUREFIRE_ARRAYS: ReadonlySet<string> = new Set(["testcase", "failure", "error", "skipped"]);

const surefireParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  isArray: (name, _path, _leaf, isAttribute) => !isAttribute && SUREFIRE_ARRAYS.has(name),
});

type XmlRecord = Record<string, unknown>;

function isXmlRecord(value: unknown): value is XmlRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attributeOf(node: XmlRecord, name: string): string | undefined {
  const value = node[`@_${name}`];
  return typeof value === "string" ? value : undefined;
}

function countAttribute(node: XmlRecord, name: string, where: string): number {
  const value = attributeOf(node, name);
  if (value === undefined || !/^\d{1,9}$/.test(value)) {
    throw new OutputError(`${where}: attribute ${name} is missing or not a number`);
  }
  return Number(value);
}

function problemMessage(entries: unknown): string {
  const first: unknown = Array.isArray(entries) ? entries[0] : undefined;
  if (typeof first === "string") {
    return first.slice(0, 300);
  }
  if (!isXmlRecord(first)) {
    return "";
  }
  const message = attributeOf(first, "message");
  const text = first["#text"];
  return (message ?? (typeof text === "string" ? text.trim() : "")).slice(0, 300);
}

function readCase(raw: unknown, where: string): SurefireCase {
  if (!isXmlRecord(raw)) {
    throw new OutputError(`${where}: a testcase has no attributes`);
  }
  const name = attributeOf(raw, "name");
  if (name === undefined || name === "") {
    throw new OutputError(`${where}: a testcase has no name`);
  }
  const base = { name, className: attributeOf(raw, "classname") ?? "" };
  if (raw["failure"] !== undefined) {
    return { ...base, outcome: "failed", message: problemMessage(raw["failure"]) };
  }
  if (raw["error"] !== undefined) {
    return { ...base, outcome: "error", message: problemMessage(raw["error"]) };
  }
  if (raw["skipped"] !== undefined) {
    return { ...base, outcome: "skipped", message: problemMessage(raw["skipped"]) };
  }
  return { ...base, outcome: "passed", message: "" };
}

/** Strictly parses one surefire TEST-*.xml. The counts in the header must agree with the test cases. */
export function parseSurefireReport(xml: string, where: string): SurefireReport {
  if (/<!DOCTYPE/i.test(xml)) {
    throw new OutputError(`${where}: DOCTYPE declarations are not accepted`);
  }
  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    throw new OutputError(`${where}: malformed XML (${validation.err.msg})`);
  }
  const document: unknown = surefireParser.parse(xml);
  const root = isXmlRecord(document) ? document["testsuite"] : undefined;
  if (!isXmlRecord(root)) {
    throw new OutputError(`${where}: no <testsuite> element`);
  }
  const rawCases = root["testcase"];
  const cases = Array.isArray(rawCases) ? rawCases.map((c) => readCase(c, where)) : [];
  const report: SurefireReport = {
    suite: attributeOf(root, "name") ?? "",
    tests: countAttribute(root, "tests", where),
    failures: countAttribute(root, "failures", where),
    errors: countAttribute(root, "errors", where),
    skipped: countAttribute(root, "skipped", where),
    cases,
  };
  const tally = (outcome: SurefireCase["outcome"]): number => cases.filter((c) => c.outcome === outcome).length;
  const agrees =
    report.tests === cases.length &&
    report.failures === tally("failed") &&
    report.errors === tally("error") &&
    report.skipped === tally("skipped");
  if (!agrees) {
    throw new OutputError(`${where}: the header counts do not match the test cases`);
  }
  return report;
}

function reportFiles(result: PhaseCompleted, directory: string): Array<{ path: string; report: SurefireReport }> {
  return filesUnder(result, directory)
    .filter((f) => /\/TEST-[^/]+\.xml$/.test(f.path))
    .map((f) => ({ path: f.path, report: parseSurefireReport(f.data.toString("utf8"), f.path) }));
}

// ---------------------------------------------------------------------------------------------
// Log excerpts
// ---------------------------------------------------------------------------------------------

const MAX_EXCERPT_LINES = 12;

/** A few telling lines of a step log: error lines when there are any, otherwise the last lines. */
export function logExcerpt(result: PhaseCompleted, path: string): string {
  const file = fileOf(result, path);
  if (file === undefined) {
    return "(no log)";
  }
  const lines = file.data
    .toString("utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  const telling = lines.filter((line) => /ERROR|SEVERE|FAIL|Exception/.test(line));
  const chosen = telling.length > 0 ? telling.slice(0, MAX_EXCERPT_LINES) : lines.slice(-MAX_EXCERPT_LINES);
  return redactSecrets(chosen.map((line) => line.slice(0, 300)).join("\n")).slice(0, 3000);
}

const MAX_DIAGNOSTIC_LINES = 20;
const MAX_DIAGNOSTIC_LINE_CHARS = 300;
const MAX_DIAGNOSTIC_CHARS = 4000;

function boundedLog(lines: readonly string[]): string {
  const text = lines.map((line) => line.slice(0, MAX_DIAGNOSTIC_LINE_CHARS)).join("\n");
  return redactSecrets(text).slice(0, MAX_DIAGNOSTIC_CHARS);
}

/**
 * The lines of a build log that matter for the candidate: the Maven [ERROR] lines that name its class (compiler,
 * Checkstyle, PMD, SpotBugs, a failing surefire test). When none does, the tail of the log, never its head. At most
 * 20 lines and 4000 characters, taken from the build output only.
 */
export function diagnosticExcerpt(result: PhaseCompleted, path: string, testClass: string): string {
  const file = fileOf(result, path);
  if (file === undefined) {
    return "(no log)";
  }
  const simpleName = testClass.slice(testClass.lastIndexOf(".") + 1);
  const lines = file.data
    .toString("utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  const naming = simpleName === "" ? [] : lines.filter((line) => line.includes("[ERROR]") && line.includes(simpleName));
  return boundedLog(naming.length > 0 ? naming.slice(0, MAX_DIAGNOSTIC_LINES) : lines.slice(-MAX_DIAGNOSTIC_LINES));
}

// ---------------------------------------------------------------------------------------------
// Original phase: three separate runs of the new test class
// ---------------------------------------------------------------------------------------------

export const ORIGINAL_RUNS = 3;

/** Extra time the original phase gets for each method it also runs on its own. */
export const SINGLE_RUN_ALLOWANCE_MS = 2 * 60 * 1000;

export interface OriginalExpectation {
  /** Fully qualified name of the new test class. */
  readonly testClass: string;
  /** Test methods that were not in the previously accepted file. */
  readonly newMethods: readonly TestMethodInfo[];
  /** The new methods, one per name, in the order the job runs them alone (`single-1`, `single-2`, ...). */
  readonly singleMethods: readonly TestMethodInfo[];
}

/** The new methods the original phase runs on their own: one per name, in source order. */
export function singleRunMethods(newMethods: readonly TestMethodInfo[]): TestMethodInfo[] {
  const seen = new Set<string>();
  return newMethods.filter((method) => {
    if (seen.has(method.name)) {
      return false;
    }
    seen.add(method.name);
    return true;
  });
}

export interface OriginalEvaluation {
  readonly runs: TestRun[];
  readonly reasons: string[];
}

/** Whether a surefire test case name belongs to `method`. Parameterized cases may only be named "[1] ...". */
export function caseBelongsTo(method: TestMethodInfo, caseName: string): boolean {
  if (caseName === method.name || caseName.startsWith(`${method.name}(`) || caseName.startsWith(`${method.name}[`)) {
    return true;
  }
  return method.parameterized && caseName.startsWith("[");
}

function describeProblems(cases: readonly SurefireCase[]): string {
  return cases
    .filter((c) => c.outcome === "failed" || c.outcome === "error")
    .slice(0, 5)
    .map((c) => (c.message === "" ? c.name : `${c.name}: ${c.message}`))
    .join("; ");
}

interface RunReading {
  readonly run: TestRun | null;
  readonly reasons: string[];
}

function readRun(result: PhaseCompleted, index: number, testClass: string): RunReading {
  const step = stepOf(result, `surefire-${index}`);
  if (step === undefined) {
    return { run: null, reasons: [`run ${index} never started`] };
  }
  const reports = reportFiles(result, `original-${index}`);
  const expectedPath = `original-${index}/TEST-${testClass}.xml`;
  const mine = reports.find((r) => r.path === expectedPath);
  const others = reports.filter((r) => r.path !== expectedPath);
  if (mine === undefined) {
    const log = diagnosticExcerpt(result, `logs/surefire-${index}.log`, testClass);
    return { run: null, reasons: [`run ${index}: no surefire report for ${testClass} (maven exit ${step.exitCode}):\n${log}`] };
  }
  const reasons: string[] = [];
  if (others.length > 0) {
    reasons.push(`run ${index}: other test classes ran as well: ${others.map((o) => o.path).join(", ")}`);
  }
  const { report } = mine;
  const run: TestRun = {
    index,
    testsRun: report.tests,
    failures: report.failures,
    errors: report.errors,
    skipped: report.skipped,
    testNames: report.cases.map((c) => c.name).sort(compareCodeUnits),
    durationMs: step.durationMs,
  };
  if (report.failures + report.errors > 0) {
    reasons.push(
      `run ${index}: ${report.failures} failure(s) and ${report.errors} error(s) in ${testClass}: ${describeProblems(report.cases)}`,
    );
  }
  if (report.skipped > 0) {
    reasons.push(`run ${index}: ${report.skipped} test(s) were skipped`);
  }
  if (step.exitCode !== 0 && reasons.length === 0) {
    reasons.push(`run ${index}: maven exited with ${step.exitCode} although the report is clean`);
  }
  return { run, reasons };
}

function crossRunReasons(runs: readonly TestRun[], expectation: OriginalExpectation): string[] {
  const [first] = runs;
  if (first === undefined) {
    return [];
  }
  const reasons: string[] = [];
  if (first.testsRun === 0) {
    reasons.push(`${expectation.testClass} ran no tests`);
  }
  for (const run of runs.slice(1)) {
    if (run.testsRun !== first.testsRun) {
      reasons.push(`flaky: run ${run.index} ran ${run.testsRun} tests, run 1 ran ${first.testsRun}`);
    } else if (run.testNames.join("\n") !== first.testNames.join("\n")) {
      reasons.push(`flaky: run ${run.index} ran different tests than run 1`);
    }
  }
  const missing = expectation.newMethods.filter((m) => !first.testNames.some((n) => caseBelongsTo(m, n)));
  if (missing.length > 0) {
    reasons.push(`new test method(s) did not run: ${missing.map((m) => m.name).join(", ")}`);
  }
  return reasons;
}

/** Judges one new method run alone (`single-<index>`): it must pass without any other test of the class. */
function readSingle(result: PhaseCompleted, index: number, method: TestMethodInfo, testClass: string): string[] {
  const where = `method ${method.name} run on its own`;
  const step = stepOf(result, `single-${index}`);
  if (step === undefined) {
    return [`${where}: the run never happened`];
  }
  const expectedPath = `single-${index}/TEST-${testClass}.xml`;
  const mine = reportFiles(result, `single-${index}`).find((r) => r.path === expectedPath);
  if (mine === undefined) {
    const log = diagnosticExcerpt(result, `logs/single-${index}.log`, testClass);
    return [`${where}: no surefire report for ${testClass} (maven exit ${step.exitCode}):\n${log}`];
  }
  const { report } = mine;
  const reasons: string[] = [];
  if (report.tests === 0) {
    reasons.push(`${where}: no test ran`);
  }
  const strangers = report.cases.filter((c) => !caseBelongsTo(method, c.name));
  if (strangers.length > 0) {
    reasons.push(`${where}: other tests ran as well: ${strangers.slice(0, 5).map((c) => c.name).join(", ")}`);
  }
  if (report.failures + report.errors > 0) {
    reasons.push(
      `${where}: it fails when it is the only test that runs, so it depends on another test or on shared state: ${describeProblems(report.cases)}`,
    );
  }
  if (report.skipped > 0) {
    reasons.push(`${where}: ${report.skipped} test(s) were skipped`);
  }
  if (step.exitCode !== 0 && reasons.length === 0) {
    reasons.push(`${where}: maven exited with ${step.exitCode} although the report is clean`);
  }
  return reasons;
}

function singleRunReasons(result: PhaseCompleted, expectation: OriginalExpectation): string[] {
  return expectation.singleMethods.flatMap((method, i) => readSingle(result, i + 1, method, expectation.testClass));
}

/** Judges the compile step, the three surefire runs and the single-method runs. Any deviation is a reason; no reasons means a pass. */
export function evaluateOriginal(result: PhaseCompleted, expectation: OriginalExpectation): OriginalEvaluation {
  const compile = stepOf(result, "compile");
  if (compile?.exitCode !== 0) {
    const exit = compile === undefined ? "missing" : String(compile.exitCode);
    return { runs: [], reasons: [`the test does not compile (exit ${exit}):\n${diagnosticExcerpt(result, "logs/compile.log", expectation.testClass)}`] };
  }
  const runs: TestRun[] = [];
  const reasons: string[] = [];
  for (let index = 1; index <= ORIGINAL_RUNS; index += 1) {
    const reading = readRun(result, index, expectation.testClass);
    reasons.push(...reading.reasons);
    if (reading.run !== null) {
      runs.push(reading.run);
    }
  }
  if (runs.length === ORIGINAL_RUNS) {
    reasons.push(...crossRunReasons(runs, expectation));
  }
  // The single runs only happen, and only matter, when the three normal runs are clean.
  if (reasons.length === 0) {
    reasons.push(...singleRunReasons(result, expectation));
  }
  return { runs, reasons };
}

// ---------------------------------------------------------------------------------------------
// Suite phase
// ---------------------------------------------------------------------------------------------

export interface SuiteExpectation {
  readonly testClass: string;
  /** Tests the target's own suite ran at the base commit. */
  readonly baselineTestCount: number;
  /** Tests the new class ran in the original phase. */
  readonly newTestCount: number;
}

export interface SuiteEvaluation {
  readonly suite: SuiteResult | null;
  readonly reasons: string[];
}

function suiteTotals(reports: ReadonlyArray<{ report: SurefireReport }>) {
  const sum = (pick: (r: SurefireReport) => number): number => reports.reduce((total, r) => total + pick(r.report), 0);
  return { tests: sum((r) => r.tests), failures: sum((r) => r.failures), errors: sum((r) => r.errors), skipped: sum((r) => r.skipped) };
}

const MAX_FAILING_SUITES = 4;

/** Judges the full build: its exit code, failures, and that the new tests were counted and not skipped. */
export function evaluateSuite(result: PhaseCompleted, expectation: SuiteExpectation): SuiteEvaluation {
  const step = stepOf(result, "verify");
  const reports = reportFiles(result, "suite");
  const totals = suiteTotals(reports);
  const exitCode = step?.exitCode ?? 255;
  const suite: SuiteResult = {
    testsRun: totals.tests,
    failures: totals.failures,
    errors: totals.errors,
    skipped: totals.skipped,
    checks: SUITE_CHECKS,
    exitCode,
    durationMs: step?.durationMs ?? 0,
  };
  const reasons: string[] = [];
  if (exitCode !== 0) {
    reasons.push(`the full build with its checks failed (exit ${step === undefined ? "missing" : exitCode}):\n${diagnosticExcerpt(result, "logs/verify.log", expectation.testClass)}`);
  }
  if (totals.failures + totals.errors > 0) {
    const failing = reports
      .filter((r) => r.report.failures + r.report.errors > 0)
      .slice(0, MAX_FAILING_SUITES)
      .map((r) => `${r.report.suite} (${describeProblems(r.report.cases)})`);
    reasons.push(`${totals.failures} failure(s) and ${totals.errors} error(s) in the suite: ${failing.join(", ")}`.slice(0, MAX_DIAGNOSTIC_CHARS));
  }
  const needed = expectation.baselineTestCount + expectation.newTestCount;
  if (totals.tests < needed) {
    reasons.push(`the suite ran ${totals.tests} tests, fewer than the ${needed} expected (baseline ${expectation.baselineTestCount} plus ${expectation.newTestCount} new)`);
  }
  const mine = reports.find((r) => r.path === `suite/TEST-${expectation.testClass}.xml`);
  if (mine === undefined) {
    reasons.push(`the suite has no report for ${expectation.testClass}`);
  } else if (mine.report.tests !== expectation.newTestCount || mine.report.skipped > 0) {
    reasons.push(`in the suite ${expectation.testClass} ran ${mine.report.tests} tests with ${mine.report.skipped} skipped, expected ${expectation.newTestCount} and none skipped`);
  }
  return { suite, reasons };
}

// ---------------------------------------------------------------------------------------------
// PIT phase
// ---------------------------------------------------------------------------------------------

export interface PitExpectation {
  readonly cluster: Cluster;
  /** Fully qualified name of the new test class. */
  readonly testClass: string;
  /** Names of the test methods added in this round; only they can earn a kill. */
  readonly newMethods: readonly string[];
  readonly baseline: readonly PitMutation[];
  readonly report: readonly PitMutation[];
}

export interface PitEvaluation {
  readonly reasons: string[];
  readonly outcomes: MutationOutcome[];
  /** Keys of every baseline survivor of the class that the new test killed. */
  readonly newlyKilled: string[];
  /** Keys of the cluster's mutations among them. */
  readonly clusterKilled: string[];
}

const IDENTIFIER_CHARACTER = /\w/;

/** True when a test name from PIT's `killingTests` names a method of `testClass` (or of a class nested in it). */
export function isNewTestName(testName: string, testClass: string): boolean {
  for (let at = testName.indexOf(testClass); at !== -1; at = testName.indexOf(testClass, at + 1)) {
    const before = at === 0 ? "" : (testName[at - 1] ?? "");
    const after = testName[at + testClass.length] ?? "";
    const startsName = before === "" || !(IDENTIFIER_CHARACTER.test(before) || before === "$" || before === ".");
    if (startsName && (after === "" || !IDENTIFIER_CHARACTER.test(after))) {
      return true;
    }
  }
  return false;
}

function keySetProblems(baseline: ReadonlyMap<string, PitMutation>, report: ReadonlyMap<string, PitMutation>): string[] {
  const missing = [...baseline.keys()].filter((k) => !report.has(k)).sort(compareCodeUnits);
  const extra = [...report.keys()].filter((k) => !baseline.has(k)).sort(compareCodeUnits);
  const reasons: string[] = [];
  if (missing.length > 0) {
    reasons.push(`${missing.length} baseline mutation(s) are missing from the PIT report: ${missing.slice(0, 5).map((k) => shortId(k)).join(", ")}`);
  }
  if (extra.length > 0) {
    reasons.push(`${extra.length} mutation(s) in the PIT report are not in the baseline: ${extra.slice(0, 5).map((k) => shortId(k)).join(", ")}`);
  }
  return reasons;
}

/**
 * Whether a PIT killing-test name is one of the methods added in this round. A method of the class that was accepted
 * earlier does not count, and neither does a name that cannot be traced to a method: nothing is credited on a guess.
 */
export function isNewMethodKill(testName: string, testClass: string, newMethods: ReadonlySet<string>): boolean {
  if (!isNewTestName(testName, testClass)) {
    return false;
  }
  const method = killingMethodName(testName, testClass);
  return method !== null && newMethods.has(method);
}

/** A kill counts only for a baseline survivor that is now exactly KILLED by a method added in this round. */
function isNewKill(before: PitMutation, after: PitMutation, testClass: string, newMethods: ReadonlySet<string>): boolean {
  const survivor = before.status === "SURVIVED" || before.status === "NO_COVERAGE";
  return survivor && after.status === "KILLED" && after.killingTests.some((t) => isNewMethodKill(t, testClass, newMethods));
}

function describeMutation(m: PitMutation): string {
  return `${shortId(m.key)} (line ${m.lineNumber}, ${m.mutator.slice(m.mutator.lastIndexOf(".") + 1)})`;
}

function regressionReasons(regressions: readonly string[], unfinished: readonly string[]): string[] {
  const reasons: string[] = [];
  if (regressions.length > 0) {
    reasons.push(`regression: ${regressions.slice(0, 5).join("; ")}`);
  }
  if (unfinished.length > 0) {
    reasons.push(`PIT did not finish ${unfinished.length} mutation(s): ${unfinished.slice(0, 5).join("; ")}`);
  }
  return reasons;
}

/**
 * Compares a PIT report with the baseline for one class. A kill counts only when the baseline status was
 * SURVIVED or NO_COVERAGE, the new status is exactly KILLED and a killing test is a method added in this round.
 * A formerly KILLED mutation that is no longer KILLED, or any key mismatch, fails the whole evaluation.
 */
export function evaluatePit(input: PitExpectation): PitEvaluation {
  const { cluster, testClass } = input;
  const newMethods = new Set(input.newMethods);
  const baseline = new Map(input.baseline.filter((m) => m.mutatedClass === cluster.className).map((m) => [m.key, m] as const));
  const report = new Map(input.report.map((m) => [m.key, m] as const));
  const reasons: string[] = [];
  if (baseline.size === 0) {
    reasons.push(`the baseline holds no mutations of ${cluster.className}`);
  }
  reasons.push(...keySetProblems(baseline, report));
  const clusterKeys = new Set(cluster.mutations.map((m) => m.key));
  const outcomes: MutationOutcome[] = [];
  const newlyKilled: string[] = [];
  const regressions: string[] = [];
  const unfinished: string[] = [];
  for (const [key, before] of [...baseline].sort(([a], [b]) => compareCodeUnits(a, b))) {
    const after = report.get(key);
    if (after === undefined) {
      continue;
    }
    const killedByNew = isNewKill(before, after, testClass, newMethods);
    if (killedByNew) {
      newlyKilled.push(key);
    }
    if (before.status === "KILLED" && after.status !== "KILLED") {
      regressions.push(`${describeMutation(before)} was KILLED and is now ${after.status}`);
    }
    if (after.status === "NOT_STARTED" || after.status === "STARTED") {
      unfinished.push(describeMutation(after));
    }
    if (clusterKeys.has(key) || before.status !== after.status) {
      outcomes.push({ key, before: before.status, after: after.status, killingTests: after.killingTests, killedByNewTest: killedByNew });
    }
  }
  reasons.push(...regressionReasons(regressions, unfinished));
  const clusterKilled = newlyKilled.filter((k) => clusterKeys.has(k));
  if (clusterKilled.length === 0) {
    reasons.push(...unkilledClusterReasons(cluster, report, testClass, newMethods));
  }
  return { reasons, outcomes, newlyKilled, clusterKilled };
}

function unkilledClusterReasons(
  cluster: Cluster,
  report: ReadonlyMap<string, PitMutation>,
  testClass: string,
  newMethods: ReadonlySet<string>,
): string[] {
  const lines = cluster.mutations.map((m) => {
    const after = report.get(m.key);
    if (after === undefined) {
      return `${shortId(m.key)}: not in the report`;
    }
    const oldOnly = after.status === "KILLED" && !after.killingTests.some((t) => isNewMethodKill(t, testClass, newMethods));
    const note = oldOnly ? " (killed only by existing tests, not by a test method added in this round)" : "";
    return `${shortId(m.key)} (line ${m.line}): ${after.status}${note}`;
  });
  return [`the new test kills none of the cluster's mutations: ${lines.join("; ")}`];
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

interface BaseState {
  readonly entries: TarEntry[];
  readonly view: BaseTreeView;
  readonly archiveHash: string;
  readonly gitHash: string;
}

interface Context {
  readonly deps: VerifierDeps;
  readonly input: VerifyInput;
  readonly started: number;
  readonly timeouts: VerifyTimeouts;
  readonly durations: { -readonly [K in keyof VerifyDurations]: number };
  readonly artifacts: ArtifactRef[];
  productionTreeHash: string;
  policyFindings: PolicyFinding[];
  runs: TestRun[];
  suite: SuiteResult | null;
  mutations: MutationOutcome[];
  newlyKilled: string[];
}

function newContext(deps: VerifierDeps, input: VerifyInput): Context {
  return {
    deps,
    input,
    started: deps.now(),
    timeouts: { ...DEFAULT_TIMEOUTS, ...input.timeouts },
    durations: { assembleMs: 0, policyMs: 0, originalMs: 0, suiteMs: 0, pitMs: 0, totalMs: 0 },
    artifacts: [],
    productionTreeHash: "",
    policyFindings: [],
    runs: [],
    suite: null,
    mutations: [],
    newlyKilled: [],
  };
}

type TimedKey = Exclude<keyof VerifyDurations, "totalMs">;

async function timed<T>(ctx: Context, key: TimedKey, work: () => Promise<T>): Promise<T> {
  const began = ctx.deps.now();
  try {
    return await work();
  } finally {
    ctx.durations[key] += ctx.deps.now() - began;
  }
}

function finalDurations(ctx: Context): VerifyDurations {
  return { ...ctx.durations, totalMs: ctx.deps.now() - ctx.started };
}

function verdictResult(ctx: Context, passed: boolean, stage: VerifyStage, reasons: readonly string[]): VerdictResult {
  const artifacts = [...ctx.artifacts].sort((a, b) => compareCodeUnits(a.path, b.path));
  return {
    kind: "verdict",
    verdict: {
      passed,
      stage,
      reasons: passed ? [] : reasons,
      policyFindings: ctx.policyFindings,
      runs: ctx.runs,
      suite: ctx.suite,
      mutations: ctx.mutations,
      newlyKilled: ctx.newlyKilled,
      imageDigest: ctx.input.imageId,
      productionTreeHash: ctx.productionTreeHash,
      artifacts,
    },
    durations: finalDurations(ctx),
  };
}

function reject(ctx: Context, stage: VerifyStage, reasons: readonly string[]): VerdictResult {
  return verdictResult(ctx, false, stage, reasons);
}

function addArtifact(ctx: Context, path: string, data: Uint8Array): void {
  ctx.artifacts.push({ name: path, path, sha256: createHash("sha256").update(data).digest("hex") });
}

const ARTIFACT_PATH = /^(?:status\.json|logs\/[^/]+|pit\/mutations\.xml|(?:original|single)-\d+\/TEST-[^/]+\.xml)$/;

function addPhaseArtifacts(ctx: Context, phase: PhaseName, result: PhaseCompleted): void {
  for (const file of result.files) {
    if (ARTIFACT_PATH.test(file.path)) {
      ctx.artifacts.push({ name: `${phase}/${file.path}`, path: `${phase}/${file.path}`, sha256: file.sha256 });
    }
  }
}

async function loadBase(ctx: Context): Promise<BaseState> {
  const { git } = ctx.deps;
  const commit = ctx.input.candidate.baseCommit;
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new InfrastructureError("policy", "git-error", "baseCommit is not a full SHA");
  }
  let archive: Uint8Array;
  let gitHash: string;
  try {
    archive = await git.archive(commit);
    gitHash = await git.tree(commit, "src/main");
  } catch (error) {
    throw new InfrastructureError("policy", "git-error", `git failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = readBaseEntries(archive);
  const archiveHash = await treeHashOrInfrastructure(entries);
  if (archiveHash !== gitHash) {
    throw new InfrastructureError(
      "policy",
      "base-tree-mismatch",
      `src/main from git archive hashes to ${archiveHash}, but git says ${gitHash}`,
    );
  }
  const files = new Map(entries.filter((e) => e.type === "file").map((e) => [e.path, e.data] as const));
  const view: BaseTreeView = { read: (path) => files.get(path)?.toString("utf8") ?? null };
  return { entries, view, archiveHash, gitHash };
}

async function treeHashOrInfrastructure(entries: readonly TarEntry[]): Promise<string> {
  try {
    return await directoryTreeHash(entries);
  } catch (error) {
    throw new InfrastructureError("policy", "git-error", `git could not hash the tree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readBaseEntries(archive: Uint8Array): TarEntry[] {
  try {
    return readTar(archive, SOURCE_TAR_LIMITS);
  } catch (error) {
    if (error instanceof TarError) {
      throw new InfrastructureError("policy", "malformed-archive", `the base archive was rejected: ${error.message}`);
    }
    throw error;
  }
}

function inputProblems(input: VerifyInput): string[] {
  const { candidate, cluster, baseline } = input;
  const problems: string[] = [];
  if (candidate.clusterId !== cluster.id || candidate.className !== cluster.className) {
    problems.push("the candidate does not belong to this cluster");
  }
  if (!Number.isSafeInteger(baseline.testCount) || baseline.testCount <= 0) {
    problems.push("the baseline test count must be a positive integer");
  }
  const byKey = new Map(baseline.mutations.map((m) => [m.key, m] as const));
  for (const mutation of cluster.mutations) {
    const known = byKey.get(mutation.key);
    if (known?.status !== mutation.baselineStatus) {
      problems.push(`cluster mutation ${shortId(mutation.key)} is not a ${mutation.baselineStatus} mutation of the baseline`);
    }
  }
  return problems;
}

function describeFinding(f: PolicyFinding): string {
  const where = f.line === null ? "" : ` (line ${f.line})`;
  return `${f.rule}: ${f.message}${where}`;
}

function policyStage(ctx: Context, base: BaseState): { rejection: VerdictResult } | { report: PolicyReport } {
  const problems = inputProblems(ctx.input);
  if (problems.length > 0) {
    return { rejection: reject(ctx, "policy", problems) };
  }
  const report = checkCandidate(ctx.input.candidate, base.view);
  ctx.policyFindings = [...report.findings];
  if (report.findings.length > 0 || report.testClass === null) {
    return { rejection: reject(ctx, "policy", report.findings.map(describeFinding)) };
  }
  return { report };
}

function candidateEntry(candidate: Candidate): TarInputEntry {
  return { path: candidate.testPath, type: "file", mode: 0o644, data: Buffer.from(candidate.content, "utf8") };
}

function missingParents(entries: readonly TarEntry[], path: string): TarInputEntry[] {
  const known = new Set(entries.map((e) => e.path));
  const segments = path.split("/").slice(0, -1);
  const result: TarInputEntry[] = [];
  for (let i = 1; i <= segments.length; i += 1) {
    const directory = segments.slice(0, i).join("/");
    if (!known.has(directory)) {
      result.push({ path: directory, type: "directory", mode: 0o755, data: Buffer.alloc(0) });
    }
  }
  return result;
}

/** Base tree plus the one candidate file, checked back against the base and against its production tree hash. */
async function assemble(ctx: Context, base: BaseState): Promise<Buffer> {
  const { candidate } = ctx.input;
  const kept: TarInputEntry[] = base.entries.filter((e) => e.path !== candidate.testPath);
  const tar = writeTar([...kept, ...missingParents(base.entries, candidate.testPath), candidateEntry(candidate)]);
  let assembled: TarEntry[];
  try {
    assembled = readTar(tar, SOURCE_TAR_LIMITS);
  } catch (error) {
    if (error instanceof TarError) {
      throw new InfrastructureError("policy", "assembly-mismatch", `the assembled tar cannot be read back: ${error.message}`);
    }
    throw error;
  }
  const changed = changedFiles(base.entries, assembled);
  if (changed.some((path) => path !== candidate.testPath)) {
    throw new InfrastructureError("policy", "assembly-mismatch", `the tar differs from the base tree in: ${changed.join(", ")}`);
  }
  const after = await treeHashOrInfrastructure(assembled);
  if (after !== base.archiveHash) {
    throw new InfrastructureError("policy", "assembly-mismatch", "the production tree changed while the tar was assembled");
  }
  return tar;
}

const STAGE_KEYS = { original: "originalMs", suite: "suiteMs", pit: "pitMs" } as const;

async function runStagePhase(
  ctx: Context,
  stage: Exclude<VerifyStage, "policy" | "complete">,
  args: readonly string[],
  tar: Uint8Array,
  extraMs = 0,
): Promise<PhaseCompleted> {
  const key = STAGE_KEYS[stage];
  const timeoutMs = ctx.timeouts[key] + extraMs;
  const result = await timed(ctx, key, () =>
    ctx.deps.runPhase({
      phase: stage,
      args,
      sourceTar: tar,
      imageId: ctx.input.imageId,
      timeoutMs,
      outDir: join(ctx.input.outDir, stage),
    }),
  );
  if (result.kind === "infrastructure") {
    throw failureOfPhase(stage, result.reason, result.message, timeoutMs);
  }
  addPhaseArtifacts(ctx, stage, result);
  return result;
}

const CANDIDATE_CAUSED: Readonly<Partial<Record<InfrastructureReason, (timeoutMs: number) => string>>> = {
  timeout: (timeoutMs) => `did not finish within ${Math.round(timeoutMs / 60_000)} minutes and was killed (an endless loop, a deadlock or far too much work)`,
  "out-of-memory": () => "was killed because it ran out of memory (exit 137): a test must not build huge inputs or keep growing data",
  "output-too-large": () => "produced far more output than allowed: a test must not print in a loop",
};

/** A rejection for the Writer when the candidate hung, exhausted memory or flooded the output; otherwise an infrastructure error. */
function failureOfPhase(stage: VerifyStage, reason: InfrastructureReason, message: string, timeoutMs: number): Error {
  const describe = CANDIDATE_CAUSED[reason];
  if (describe === undefined) {
    return new InfrastructureError(stage, reason, message);
  }
  return new PhaseRejection(stage, `the ${stage} phase with this test ${describe(timeoutMs)}; the same phase passes on the baseline without it, so remove or fix the test that causes this`);
}

async function originalStage(ctx: Context, tar: Uint8Array, report: PolicyReport): Promise<VerdictResult | null> {
  const testClass = report.testClass ?? "";
  const singleMethods = singleRunMethods(report.newTestMethods);
  const args = [ctx.input.candidate.testClassName, singleMethods.map((m) => m.name).join(",")].filter((a) => a !== "");
  const result = await runStagePhase(ctx, "original", args, tar, singleMethods.length * SINGLE_RUN_ALLOWANCE_MS);
  const evaluation = guardOutput("original", () =>
    evaluateOriginal(result, { testClass, newMethods: report.newTestMethods, singleMethods }),
  );
  ctx.runs = evaluation.runs;
  return evaluation.reasons.length > 0 ? reject(ctx, "original", evaluation.reasons) : null;
}

async function suiteStage(ctx: Context, tar: Uint8Array, report: PolicyReport): Promise<VerdictResult | null> {
  const result = await runStagePhase(ctx, "suite", [], tar);
  const newTestCount = ctx.runs[0]?.testsRun ?? 0;
  const evaluation = guardOutput("suite", () =>
    evaluateSuite(result, {
      testClass: report.testClass ?? "",
      baselineTestCount: ctx.input.baseline.testCount,
      newTestCount,
    }),
  );
  ctx.suite = evaluation.suite;
  return evaluation.reasons.length > 0 ? reject(ctx, "suite", evaluation.reasons) : null;
}

function guardOutput<T>(stage: VerifyStage, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof OutputError || error instanceof PitParseError) {
      throw new InfrastructureError(stage, "malformed-output", error.message);
    }
    throw error;
  }
}

function pitStepReasons(result: PhaseCompleted): string[] {
  const compile = stepOf(result, "compile");
  if (compile?.exitCode !== 0) {
    return [`the test does not compile for PIT (exit ${compile?.exitCode ?? "missing"}):\n${logExcerpt(result, "logs/compile.log")}`];
  }
  const pit = stepOf(result, "pit");
  if (pit?.exitCode !== 0) {
    return [`PIT failed (exit ${pit?.exitCode ?? "missing"}); the tests may not pass under PIT:\n${logExcerpt(result, "logs/pit.log")}`];
  }
  return [];
}

async function pitStage(ctx: Context, tar: Uint8Array, report: PolicyReport): Promise<VerdictResult> {
  const { cluster } = ctx.input;
  const result = await runStagePhase(ctx, "pit", [cluster.className], tar);
  const stepReasons = pitStepReasons(result);
  if (stepReasons.length > 0) {
    return reject(ctx, "pit", stepReasons);
  }
  const file = fileOf(result, "pit/mutations.xml");
  if (file === undefined) {
    throw new InfrastructureError("pit", "malformed-output", "PIT exited cleanly but wrote no pit/mutations.xml");
  }
  const evaluation = guardOutput("pit", () =>
    evaluatePit({
      cluster,
      testClass: report.testClass ?? "",
      newMethods: report.newTestMethods.map((m) => m.name),
      baseline: ctx.input.baseline.mutations,
      report: parseMutationsXml(file.data.toString("utf8")).mutations,
    }),
  );
  ctx.mutations = evaluation.outcomes;
  ctx.newlyKilled = evaluation.newlyKilled;
  if (evaluation.reasons.length > 0) {
    return reject(ctx, "pit", evaluation.reasons);
  }
  return verdictResult(ctx, true, "complete", []);
}

function recordInputs(ctx: Context, tar: Buffer): void {
  const { candidate, outDir } = ctx.input;
  writeFileAtomic(join(outDir, "source.tar"), tar);
  writeFileAtomic(join(outDir, "candidate.java"), candidate.content);
  addArtifact(ctx, "source.tar", tar);
  addArtifact(ctx, "candidate.java", Buffer.from(candidate.content, "utf8"));
}

async function runStages(ctx: Context): Promise<VerdictResult> {
  const base = await timed(ctx, "assembleMs", () => loadBase(ctx));
  ctx.productionTreeHash = base.gitHash;
  const policy = await timed(ctx, "policyMs", () => Promise.resolve(policyStage(ctx, base)));
  if ("rejection" in policy) {
    return policy.rejection;
  }
  const tar = await timed(ctx, "assembleMs", () => assemble(ctx, base));
  recordInputs(ctx, tar);
  const stopped =
    (await originalStage(ctx, tar, policy.report)) ?? (await suiteStage(ctx, tar, policy.report));
  return stopped ?? (await pitStage(ctx, tar, policy.report));
}

/**
 * Verifies one candidate. Returns a verdict (passed or rejected, with precise reasons for the Writer) or an
 * infrastructure result when the verification itself could not be carried out.
 */
export async function verifyCandidate(deps: VerifierDeps, input: VerifyInput): Promise<VerifyResult> {
  const ctx = newContext(deps, input);
  try {
    return await runStages(ctx);
  } catch (error) {
    if (error instanceof PhaseRejection) {
      return reject(ctx, error.stage, [error.message]);
    }
    if (error instanceof InfrastructureError) {
      return {
        kind: "infrastructure",
        stage: error.stage,
        reason: error.reason,
        message: redactSecrets(error.message),
        durations: finalDurations(ctx),
      };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Git source
// ---------------------------------------------------------------------------------------------

const execFileAsync = promisify(execFile);

/**
 * Settings that make `git archive` write the stored bytes. With core.autocrlf=true, common on Windows, an archive
 * would hold CRLF text while the blobs hold LF, and the container would build different sources than the commit.
 */
export const GIT_VERBATIM_ARCHIVE: readonly string[] = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];

/** Reads the base tree from a local clone. The commit must be a full SHA; Git is found at a fixed location. */
export function createGitSource(repositoryDir: string): VerifierGit {
  const run = async (args: readonly string[]): Promise<Buffer> => {
    const { stdout } = await execFileAsync(gitExecutable(), [...GIT_VERBATIM_ARCHIVE, "-C", repositoryDir, ...args], {
      encoding: "buffer",
      maxBuffer: 1024 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  };
  const checked = (commit: string): string => {
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new Error("commit must be a full lowercase SHA");
    }
    return commit;
  };
  return {
    archive: async (commit) => run(["archive", "--format=tar", `${checked(commit)}^{tree}`]),
    tree: async (commit, path) => (await run(["rev-parse", `${checked(commit)}:${path}`])).toString("utf8").trim(),
  };
}
