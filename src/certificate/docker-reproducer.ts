/**
 * The {@link ReproducePort} for real: rebuilds the target from a fresh (or given local) clone at the base commit,
 * applies the archived patch with `git apply`, and runs the verifier phases in the Docker image.
 *
 *   1. clone at the base commit, hash `src/main` (before)
 *   2. find the verifier image (recorded id, then the content-hash tag) or build it from the archived files
 *   3. phase `pit` on the target class with the unmodified base source: the original statuses
 *   4. `git apply` of the patch in the scratch clone, `git status` for the changed files, hash `src/main` (after)
 *   5. phase `original` and phase `pit` with the patched source
 *
 * It returns observations only. It never decides pass or fail; `verify.ts` compares. A problem of the
 * environment (Git, Docker, network, timeout, image build) throws {@link ReproduceInfrastructureError}; any other
 * throw is a failed reproduction. Docker and Git are reached through injected functions, so tests need no Docker.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { compareCodeUnits } from "../compare.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { parseMutationsXml, pitReportProblem, PitParseError } from "../pit/parse.js";
import { parseTargetConfig, type TargetConfig } from "../pit/target.js";
import { gitExecutable } from "../tools/executables.js";
import {
  fileOf,
  filesUnder,
  readTar,
  runDockerCommand,
  runPhase,
  SOURCE_TAR_LIMITS,
  stepOf,
  TarError,
  writeTar,
  type PhaseCompleted,
  type PhaseName,
  type PhaseResult,
  type RunPhaseInput,
  type TarEntry,
} from "../verify/docker.js";
import {
  baseImageDigest,
  buildVerifierImage,
  defineImage,
  findImage,
  inspectImage,
  writeBuildContext,
  type DockerCommand,
} from "../verify/image.js";
import {
  DEFAULT_TIMEOUTS,
  directoryTreeHash,
  GIT_VERBATIM_ARCHIVE,
  logExcerpt,
  ORIGINAL_RUNS,
  parseSurefireReport,
  type VerifyTimeouts,
} from "../verify/verifier.js";
import {
  ReproduceInfrastructureError,
  type ObservedMutation,
  type ObservedTestCounts,
  type ReproduceObservation,
  type ReproducePort,
  type ReproduceRequest,
} from "./reproduce-port.js";

const execFileAsync = promisify(execFile);

/** Runs Git with an argument array. `cwd` is the repository directory, or null for commands such as `clone`. */
export type GitRunner = (cwd: string | null, args: readonly string[]) => Promise<Buffer>;

export interface DockerReproducerDeps {
  readonly git: GitRunner;
  readonly runPhase: (input: RunPhaseInput) => Promise<PhaseResult>;
  readonly docker: DockerCommand;
  readonly timeouts: VerifyTimeouts;
}

export interface DockerReproducerOptions {
  /** The validated target configuration (config/target.json). Read only when the image has to be built. */
  readonly loadConfig: () => TargetConfig;
  readonly deps?: Partial<DockerReproducerDeps>;
}

const GIT_TIMEOUT_MS = 15 * 60 * 1000;
const COMMIT = /^[0-9a-f]{40}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const RELATIVE_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const CLASS_NAME = /^[A-Za-z_]\w*$/;
const QUALIFIED_CLASS = /^[A-Za-z_]\w*(?:\.[A-Za-z_][A-Za-z0-9_$]*)*$/;
const REMOTE_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/;

function defaultGit(): GitRunner {
  return async (cwd, args) => {
    const prefix = cwd === null ? [] : ["-C", cwd];
    const { stdout } = await execFileAsync(gitExecutable(), [...GIT_VERBATIM_ARCHIVE, ...prefix, ...args], {
      encoding: "buffer",
      maxBuffer: 1024 * 1024 * 1024,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  };
}

function defaultDeps(): DockerReproducerDeps {
  return {
    git: defaultGit(),
    runPhase: (input) => runPhase(input),
    docker: runDockerCommand,
    timeouts: DEFAULT_TIMEOUTS,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function infrastructure(what: string, error: unknown): ReproduceInfrastructureError {
  return new ReproduceInfrastructureError(`${what}: ${messageOf(error)}`);
}

function sha256Of(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function text(buffer: Buffer): string {
  return buffer.toString("utf8").trim();
}

// ---------------------------------------------------------------------------------------------
// Request checks
// ---------------------------------------------------------------------------------------------

/** Throws (a failed reproduction) for a request that must not reach Git or Docker. */
export function requestProblems(request: ReproduceRequest): string[] {
  const problems: string[] = [];
  if (!COMMIT.test(request.target.baseCommit)) problems.push("the base commit is not a full lowercase SHA");
  if (!COMMIT.test(request.target.finalCandidateCommit)) problems.push("the final candidate commit is not a full lowercase SHA");
  const { existingClone } = request.target;
  if (existingClone === null && !REMOTE_URL.test(request.target.repository)) {
    problems.push("the repository must be an https:// URL");
  }
  if (existingClone !== null && !isAbsolute(existingClone)) problems.push("the existing clone must be an absolute path");
  if (!RELATIVE_PATH.test(request.testPath)) problems.push("the test path is not a plain relative path");
  if (!CLASS_NAME.test(request.testClassName)) problems.push("the test class name is not a plain class name");
  if (!QUALIFIED_CLASS.test(request.targetClass)) problems.push("the target class is not a class name");
  if (!isAbsolute(request.workDir) || !isAbsolute(request.patchPath)) problems.push("workDir and patchPath must be absolute");
  if (!IMAGE_ID.test(request.verifier.imageId)) problems.push("the recorded image id is not a sha256 image id");
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Checkout and patch
// ---------------------------------------------------------------------------------------------

interface Checkout {
  readonly dir: string;
  readonly baseTar: Buffer;
  readonly baseTreeHash: string;
}

/** A tar of `treeish` as the container will receive it, checked against Git's own hash of src/main. */
async function sourceTar(git: GitRunner, dir: string, treeish: string, expectedHash: string): Promise<{ tar: Buffer; entries: TarEntry[] }> {
  const archive = await git(dir, ["archive", "--format=tar", treeish]);
  let entries: TarEntry[];
  try {
    entries = readTar(archive, SOURCE_TAR_LIMITS);
  } catch (error) {
    if (error instanceof TarError) {
      throw new Error(`the source archive was rejected: ${error.message}`);
    }
    throw error;
  }
  const archiveHash = await directoryTreeHash(entries);
  if (archiveHash !== expectedHash) {
    throw new Error(`src/main from git archive hashes to ${archiveHash}, but git says ${expectedHash}`);
  }
  return { tar: writeTar(entries), entries };
}

async function cloneAtBase(request: ReproduceRequest, git: GitRunner): Promise<string> {
  const dir = resolveInWorkspace(request.workDir, "checkout");
  const source = request.target.existingClone ?? request.target.repository;
  const { baseCommit } = request.target;
  try {
    await git(null, ["clone", "--quiet", "--no-checkout", "--", source, dir]);
    const present = await git(dir, ["cat-file", "-t", `${baseCommit}^{commit}`]).then(
      (out) => text(out) === "commit",
      () => false,
    );
    if (!present) {
      await git(dir, ["fetch", "--quiet", "origin", baseCommit]);
    }
    await git(dir, ["checkout", "--quiet", "--detach", baseCommit]);
  } catch (error) {
    throw infrastructure("could not clone the target at the base commit", error);
  }
  const head = text(await git(dir, ["rev-parse", "HEAD"]));
  if (head !== baseCommit) {
    throw new Error(`the checkout is at ${head}, not at the base commit ${baseCommit}`);
  }
  return dir;
}

async function prepareCheckout(request: ReproduceRequest, git: GitRunner): Promise<Checkout> {
  const dir = await cloneAtBase(request, git);
  const baseTreeHash = text(await git(dir, ["rev-parse", "HEAD:src/main"]));
  const base = await sourceTar(git, dir, `${request.target.baseCommit}^{tree}`, baseTreeHash);
  return { dir, baseTar: base.tar, baseTreeHash };
}

/** Paths from `git status --porcelain=v1 -z`: both sides of a rename or copy, sorted. */
export function parsePorcelain(raw: string): string[] {
  const tokens = raw.split("\0").filter((token) => token !== "");
  const paths = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    paths.add(token.slice(3));
    if (/[RC]/.test(token.slice(0, 2))) {
      index += 1;
      paths.add(tokens[index] ?? "");
    }
  }
  paths.delete("");
  return [...paths].sort(compareCodeUnits);
}

interface Patched {
  readonly tar: Buffer;
  /** Git tree of the whole patched checkout (`git write-tree`). */
  readonly treeHash: string;
  readonly productionTreeHash: string;
  readonly changedFiles: readonly string[];
  readonly testSha256: string;
}

async function applyPatch(request: ReproduceRequest, git: GitRunner, checkout: Checkout): Promise<Patched> {
  await git(checkout.dir, ["apply", "--whitespace=nowarn", request.patchPath]);
  const status = await git(checkout.dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const changedFiles = parsePorcelain(status.toString("utf8"));
  await git(checkout.dir, ["add", "--all"]);
  const tree = text(await git(checkout.dir, ["write-tree"]));
  const productionTreeHash = text(await git(checkout.dir, ["rev-parse", `${tree}:src/main`]));
  const patched = await sourceTar(git, checkout.dir, tree, productionTreeHash);
  const test = patched.entries.find((entry) => entry.type === "file" && entry.path === request.testPath);
  if (test === undefined) {
    throw new Error(`the patched checkout has no file ${request.testPath}`);
  }
  return { tar: patched.tar, treeHash: tree, productionTreeHash, changedFiles, testSha256: sha256Of(test.data) };
}

/**
 * The tree of the certificate's final candidate commit, fetched from the clone's origin when the clone lacks it, or
 * null when the commit cannot be obtained (it is then not verified, and never reported as verified).
 */
export async function finalCandidateTree(git: GitRunner, dir: string, commit: string): Promise<string | null> {
  const present = await git(dir, ["cat-file", "-t", `${commit}^{commit}`]).then(
    (out) => text(out) === "commit",
    () => false,
  );
  if (!present) {
    await git(dir, ["fetch", "--quiet", "origin", commit]).catch(() => undefined);
  }
  return git(dir, ["rev-parse", "--verify", `${commit}^{tree}`]).then(
    (out) => text(out),
    () => null,
  );
}

// ---------------------------------------------------------------------------------------------
// The verifier image
// ---------------------------------------------------------------------------------------------

interface ResolvedImage {
  readonly id: string;
  readonly rebuilt: boolean;
  /** Facts the report shows about how the image was found or built. */
  readonly notes: readonly string[];
}

interface RecordedConfig {
  readonly config: TargetConfig;
  readonly notes: readonly string[];
}

/** Notes for every recorded value the local configuration does not have. */
function differences(local: TargetConfig, request: ReproduceRequest): string[] {
  const v = request.verifier;
  const pairs: ReadonlyArray<readonly [string, string, string]> = [
    ["PIT", local.pitVersion, v.pitVersion],
    ["pit junit5 plugin", local.pitJunit5PluginVersion, v.junitPluginVersion],
    ["mutators", local.mutators, request.mutators],
    ["commons-text", local.commonsTextVersion, v.commonsTextVersion ?? local.commonsTextVersion],
    ["commons-lang3", local.commonsLang3Version, v.commonsLang3Version ?? local.commonsLang3Version],
    ["PIT threads", String(local.threads), String(v.threads ?? local.threads)],
    ["targetClasses", local.targetClasses.join(","), (v.targetClasses ?? local.targetClasses).join(",")],
    ["targetTests", local.targetTests, v.targetTests ?? local.targetTests],
  ];
  return pairs
    .filter(([, localValue, recorded]) => localValue !== recorded)
    .map(([what, localValue, recorded]) => `the local configuration has ${what} ${localValue}, the certificate recorded ${recorded}`);
}

/**
 * The configuration an image is rebuilt with: the CERTIFICATE's values for what it records (tool versions, commons-text
 * and commons-lang3, PIT threads, targetClasses and targetTests), the local configuration only for what an older
 * certificate does not record, and the notes say so. JDK and Maven come from the digest-pinned base
 * image of the archived Dockerfile, which is checked against the recorded digest before anything is built.
 */
export function recordedConfig(local: TargetConfig, request: ReproduceRequest): RecordedConfig {
  const v = request.verifier;
  const notes = differences(local, request).map((d) => `${d}; the recorded value is used`);
  if (v.commonsTextVersion === null || v.commonsLang3Version === null) {
    notes.push("the certificate does not record its commons-text and commons-lang3 versions; the local configuration's were used for those");
  }
  if (v.threads === null || v.targetClasses === null || v.targetTests === null) {
    notes.push("the certificate does not record its PIT threads, targetClasses and targetTests (an older certificate); the local configuration's were used for those");
  }
  notes.push(`JDK ${v.jdk} and Maven ${v.maven} are those of the base image ${v.baseImageDigest}, pinned by the archived Dockerfile`);
  const config: TargetConfig = {
    ...local,
    baseCommit: request.target.baseCommit,
    pitVersion: v.pitVersion,
    pitJunit5PluginVersion: v.junitPluginVersion,
    commonsTextVersion: v.commonsTextVersion ?? local.commonsTextVersion,
    commonsLang3Version: v.commonsLang3Version ?? local.commonsLang3Version,
    threads: v.threads ?? local.threads,
    targetClasses: v.targetClasses ?? local.targetClasses,
    targetTests: v.targetTests ?? local.targetTests,
    mutators: request.mutators,
  };
  return { config: validatedConfig(config), notes };
}

/** Recorded values come from the certificate, so they pass the same strict checks as config/target.json before any build. */
function validatedConfig(config: TargetConfig): TargetConfig {
  try {
    return parseTargetConfig(config);
  } catch (error) {
    throw new Error(`the certificate records a verifier configuration that is not valid: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function lookUp(docker: DockerCommand, reference: string): ReturnType<typeof findImage> {
  try {
    return await findImage(reference, docker);
  } catch (error) {
    throw infrastructure("could not ask Docker for the verifier image", error);
  }
}

async function buildFromArchive(
  request: ReproduceRequest,
  options: DockerReproducerOptions,
  deps: DockerReproducerDeps,
  checkout: Checkout,
): Promise<ResolvedImage> {
  const { config, notes: configNotes } = recordedConfig(options.loadConfig(), request);
  const notes = ["the recorded image is not present locally; the image was rebuilt from the archived files", ...configNotes];
  const definition = defineImage(
    readFileText(request.verifier.dockerfilePath),
    readFileText(request.verifier.jobScriptPath),
    config,
  );
  if (baseImageDigest(definition.baseReference) !== request.verifier.baseImageDigest) {
    throw new Error("the archived Dockerfile pins a different base image than the certificate records");
  }
  const reused = await lookUp(deps.docker, definition.tag);
  if (reused !== null) {
    return { id: reused.id, rebuilt: reused.id !== request.verifier.imageId, notes };
  }
  const contextDir = resolveInWorkspace(request.workDir, "verifier-context");
  try {
    writeBuildContext(contextDir, definition, checkout.baseTar);
    await buildVerifierImage({
      contextDir,
      tag: definition.tag,
      config,
      logFile: resolveInWorkspace(request.workDir, "verifier-build.log"),
      logLabel: "verifier-build.log in the work directory",
      run: deps.docker,
    });
    return { id: (await inspectImage(definition.tag, deps.docker)).id, rebuilt: true, notes };
  } catch (error) {
    throw infrastructure("could not build the verifier image from the archived Dockerfile", error);
  }
}

function readFileText(path: string): string {
  return readFileSync(path, "utf8");
}

/** The recorded image when it exists locally; otherwise the image of the archived files' content hash, built if absent. */
async function resolveImage(
  request: ReproduceRequest,
  options: DockerReproducerOptions,
  deps: DockerReproducerDeps,
  checkout: Checkout,
): Promise<ResolvedImage> {
  const recorded = await lookUp(deps.docker, request.verifier.imageId);
  if (recorded !== null) {
    return { id: recorded.id, rebuilt: false, notes: [] };
  }
  return buildFromArchive(request, options, deps, checkout);
}

// ---------------------------------------------------------------------------------------------
// Phases and their results
// ---------------------------------------------------------------------------------------------

interface PhaseJob {
  readonly name: PhaseName;
  readonly label: string;
  readonly args: readonly string[];
  readonly tar: Uint8Array;
  readonly timeoutMs: number;
}

async function runJob(request: ReproduceRequest, deps: DockerReproducerDeps, image: ResolvedImage, job: PhaseJob): Promise<PhaseCompleted> {
  const outDir = resolveInWorkspace(request.workDir, `phase-${job.label}`);
  mkdirSync(outDir, { recursive: true });
  const result = await deps.runPhase({
    phase: job.name,
    args: job.args,
    sourceTar: job.tar,
    imageId: image.id,
    timeoutMs: job.timeoutMs,
    outDir,
  });
  if (result.kind === "infrastructure") {
    throw new ReproduceInfrastructureError(`phase ${job.name} (${job.label}) could not run (${result.reason}): ${result.message}`);
  }
  return result;
}

function stepProblem(result: PhaseCompleted, step: string, log: string, what: string): string | null {
  const found = stepOf(result, step);
  if (found?.exitCode === 0) {
    return null;
  }
  return `${what} (exit ${found?.exitCode ?? "missing"}):\n${logExcerpt(result, log)}`;
}

/** The mutations of a PIT phase. A PIT run that did not finish cleanly or wrote no report is an error. */
export function observePit(result: PhaseCompleted, label: string): ObservedMutation[] {
  const problem =
    stepProblem(result, "compile", "logs/compile.log", `the source does not compile for PIT (${label})`) ??
    stepProblem(result, "pit", "logs/pit.log", `PIT failed (${label})`);
  if (problem !== null) {
    throw new Error(problem);
  }
  const file = fileOf(result, "pit/mutations.xml");
  if (file === undefined) {
    throw new Error(`PIT exited cleanly but wrote no pit/mutations.xml (${label})`);
  }
  try {
    const report = parseMutationsXml(file.data.toString("utf8"));
    const incomplete = pitReportProblem(report);
    if (incomplete !== null) {
      throw new Error(`${incomplete} (${label})`);
    }
    return report.mutations.map((m) => ({ key: m.key, status: m.status, killingTests: m.killingTests }));
  } catch (error) {
    if (error instanceof PitParseError) {
      throw new Error(`the PIT report cannot be read (${label}): ${error.message}`);
    }
    throw error;
  }
}

interface OriginalRun {
  readonly testsRun: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly testNames: readonly string[];
}

function readOriginalRun(result: PhaseCompleted, index: number, testClassName: string): OriginalRun {
  if (stepOf(result, `surefire-${index}`) === undefined) {
    throw new Error(`original run ${index} never started`);
  }
  const prefix = `original-${index}`;
  const reports = filesUnder(result, prefix).filter((file) => {
    const match = /^[^/]+\/TEST-(.+)\.xml$/.exec(file.path);
    const name = match?.[1];
    return name !== undefined && (name === testClassName || name.endsWith(`.${testClassName}`));
  });
  const [report, ...others] = reports;
  if (report === undefined || others.length > 0) {
    throw new Error(`original run ${index} has ${reports.length} surefire report(s) for ${testClassName}, expected exactly one`);
  }
  const parsed = parseSurefireReport(report.data.toString("utf8"), report.path);
  return {
    testsRun: parsed.tests,
    failures: parsed.failures,
    errors: parsed.errors,
    skipped: parsed.skipped,
    testNames: parsed.cases.map((c) => c.name).sort(compareCodeUnits),
  };
}

/** The new test class's results over the three separate runs. Runs that disagree are flaky, not observable. */
export function observeOriginal(result: PhaseCompleted, testClassName: string): ObservedTestCounts {
  const compile = stepProblem(result, "compile", "logs/compile.log", "the new test does not compile");
  if (compile !== null) {
    throw new Error(compile);
  }
  const runs = Array.from({ length: ORIGINAL_RUNS }, (_, i) => readOriginalRun(result, i + 1, testClassName));
  const [first, ...rest] = runs;
  if (first === undefined) {
    throw new Error("no original run was read");
  }
  for (const run of rest) {
    if (run.testsRun !== first.testsRun || run.testNames.join("\n") !== first.testNames.join("\n")) {
      throw new Error("flaky: the original runs did not run the same tests");
    }
  }
  const sum = (pick: (r: OriginalRun) => number): number => runs.reduce((total, r) => total + pick(r), 0);
  return {
    testsRun: first.testsRun,
    failures: sum((r) => r.failures),
    errors: sum((r) => r.errors),
    skipped: sum((r) => r.skipped),
    testNames: first.testNames,
  };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

async function reproduce(request: ReproduceRequest, options: DockerReproducerOptions, deps: DockerReproducerDeps): Promise<ReproduceObservation> {
  const problems = requestProblems(request);
  if (problems.length > 0) {
    throw new Error(`the reproduction request is not valid: ${problems.join("; ")}`);
  }
  mkdirSync(request.workDir, { recursive: true });
  const checkout = await prepareCheckout(request, deps.git);
  const image = await resolveImage(request, options, deps, checkout);
  const target = [request.targetClass];

  const without = await runJob(request, deps, image, {
    name: "pit",
    label: "pit-base",
    args: target,
    tar: checkout.baseTar,
    timeoutMs: deps.timeouts.pitMs,
  });
  const pitWithoutTest = observePit(without, "base source");

  const patched = await applyPatch(request, deps.git, checkout);
  const finalCandidateTreeHash = await finalCandidateTree(deps.git, checkout.dir, request.target.finalCandidateCommit);
  const original = await runJob(request, deps, image, {
    name: "original",
    label: "original",
    args: [request.testClassName],
    tar: patched.tar,
    timeoutMs: deps.timeouts.originalMs,
  });
  const observedOriginal = observeOriginal(original, request.testClassName);
  const withPatch = await runJob(request, deps, image, {
    name: "pit",
    label: "pit-patched",
    args: target,
    tar: patched.tar,
    timeoutMs: deps.timeouts.pitMs,
  });

  return {
    productionTreeHash: patched.productionTreeHash,
    changedFiles: patched.changedFiles,
    patchedTestSha256: patched.testSha256,
    patchedTreeHash: patched.treeHash,
    finalCandidateTreeHash,
    notes: image.notes,
    imageId: image.id,
    imageRebuilt: image.rebuilt,
    original: observedOriginal,
    pitWithoutTest,
    pitWithTest: observePit(withPatch, "patched source"),
  };
}

/** The reproduction port backed by Git and Docker. `options.deps` replaces them in tests. */
export function createDockerReproducer(options: DockerReproducerOptions): ReproducePort {
  const deps: DockerReproducerDeps = { ...defaultDeps(), ...options.deps };
  return { reproduce: (request) => reproduce(request, options, deps) };
}
