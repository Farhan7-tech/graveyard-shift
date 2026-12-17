/**
 * Scout/Mutator baseline: run the target's tests, then PIT N times with identical settings, compare the runs
 * and write evidence/pit/<UTC timestamp>-baseline.json. Spawning lives here; all logic lives in src/pit.
 *
 *   npx tsx scripts/pit-baseline.ts --target <name> --work <name> --runs 2
 *
 * --target and --work are names inside the work root (environment variable GRAVEYARD_WORK_ROOT, default
 * .work under the current directory), never free paths: the target checkout is <root>/<target> and the
 * scratch directory is <root>/<work>. The work directory must be outside AppData, hold no comma, and sit
 * outside the target checkout. The target is never modified.
 * Exit codes: 0 stable and clean, 1 unstable, changed tree or a failed step, 2 usage error or missing prerequisite.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { baselineAccepted, buildBaselineEvidence, findForbiddenStrings, type RunInput } from "../src/pit/evidence.js";
import {
  dependencyGetCommand,
  launcherCoordinate,
  localRepositoryJar,
  mavenLauncherArgv,
  parseSurefireTotals,
  pitArgv,
  pitCoordinates,
  pitEnvironment,
  workDirProblem,
  classpathArtifactVersion,
  type MavenCoordinate,
  type SurefireTotals,
} from "../src/pit/maven.js";
import { parseMutationsXml } from "../src/pit/parse.js";
import { parseTargetConfig, type TargetConfig } from "../src/pit/target.js";
import { gitExecutable } from "../src/tools/executables.js";

class UsageError extends Error {}

interface ProcessResult {
  readonly exitCode: number | null;
  readonly output: string;
  readonly durationMs: number;
}

/** The validated command line: every path is built from the work root, never from a raw argument. */
interface Setup {
  readonly target: string;
  readonly work: string;
  readonly tmpDir: string;
  readonly runCount: number;
  readonly config: TargetConfig;
}

function say(message: string): void {
  console.error(`[pit-baseline] ${message}`);
}

/** Spawn with an argv array and no shell. Output is kept and, when given, copied to a log file. */
function runProcess(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; logFile?: string },
): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    const log = options.logFile === undefined ? null : createWriteStream(options.logFile);
    const chunks: string[] = [];
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      chunks.push(text);
      log?.write(text);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      log?.end();
      reject(error);
    });
    child.on("close", (exitCode) => {
      log?.end();
      resolvePromise({ exitCode, output: chunks.join(""), durationMs: Date.now() - started });
    });
  });
}

function javaCommand(): string {
  const home = process.env["JAVA_HOME"];
  if (home) {
    const candidate = join(home, "bin", process.platform === "win32" ? "java.exe" : "java");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "java";
}

/** Maven home named by MAVEN_HOME or M2_HOME, or the parent of the PATH directory that holds mvn.cmd. */
function findMavenHome(): string {
  for (const value of [process.env["MAVEN_HOME"], process.env["M2_HOME"]]) {
    if (value && existsSync(join(value, "boot"))) {
      return value;
    }
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, "mvn.cmd"))) {
      return dirname(dir);
    }
  }
  throw new UsageError("cannot find Maven: set MAVEN_HOME or put mvn.cmd on PATH");
}

/** The classworlds launcher jar of a Maven home; the home must also hold bin/m2.conf. */
function findClassworldsJar(home: string): string {
  const jar = readdirSync(join(home, "boot")).find((name) => /^plexus-classworlds-.*\.jar$/.test(name));
  if (jar === undefined || !existsSync(join(home, "bin", "m2.conf"))) {
    throw new UsageError("Maven installation lacks boot/plexus-classworlds-*.jar or bin/m2.conf");
  }
  return join(home, "boot", jar);
}

/**
 * On Windows mvn is mvn.cmd and Node refuses to spawn a batch file without a shell. Start Maven the way
 * mvn.cmd does instead: java plus the classworlds launcher, all arguments fixed or plain argv entries.
 */
function mavenInvocation(projectDir: string, args: readonly string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") {
    return { command: "mvn", args: [...args] };
  }
  const home = findMavenHome();
  return {
    command: javaCommand(),
    args: mavenLauncherArgv({ mavenHome: home, classworldsJar: findClassworldsJar(home), projectDir, args }),
  };
}

function runMaven(projectDir: string, args: readonly string[], logFile: string): Promise<ProcessResult> {
  const invocation = mavenInvocation(projectDir, args);
  return runProcess(invocation.command, invocation.args, { cwd: projectDir, logFile });
}

async function git(target: string, args: readonly string[]): Promise<string> {
  const result = await runProcess(gitExecutable(), ["-C", target, ...args], { cwd: target });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.output.trim()}`);
  }
  return result.output;
}

async function treeIsClean(target: string): Promise<boolean> {
  return (await git(target, ["status", "--porcelain"])).trim() === "";
}

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function timestampForFile(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(/[-:]/g, "");
}

function parseRunCount(text: string): number {
  const runCount = Number(text);
  if (!Number.isInteger(runCount) || runCount < 2 || runCount > 10) {
    throw new UsageError("--runs must be an integer from 2 to 10 (stability needs at least two runs)");
  }
  return runCount;
}

function isOutside(parent: string, child: string): boolean {
  const fromParent = relative(parent, child);
  return fromParent === ".." || fromParent.startsWith(`..${sep}`) || isAbsolute(fromParent);
}

/** Reads the command line. `--target` and `--work` are names inside the work root and become paths below it. */
function readSetup(): Setup {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      work: { type: "string" },
      runs: { type: "string", default: "2" },
    },
  });
  if (!values.target || !values.work) {
    throw new UsageError("usage: pit-baseline --target <name> --work <name> --runs 2 (names inside GRAVEYARD_WORK_ROOT)");
  }
  const runCount = parseRunCount(values.runs);
  const root = workRoot();
  mkdirSync(root, { recursive: true });
  const target = resolveInWorkspace(root, values.target);
  const work = resolveInWorkspace(root, values.work);
  const problem = workDirProblem(work);
  if (problem !== null) {
    throw new UsageError(problem);
  }
  if (!isOutside(target, work)) {
    throw new UsageError("--work must be outside the target checkout");
  }
  if (!existsSync(join(target, "pom.xml"))) {
    throw new UsageError("--target is not a Maven checkout (no pom.xml)");
  }
  const config = parseTargetConfig(JSON.parse(readFileSync(join(repositoryRoot(), "config", "target.json"), "utf8")));
  const tmpDir = join(work, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  return { target, work, tmpDir, runCount, config };
}

/** The target must be exactly the pinned base and clean. Returns the head commit. */
async function checkTargetCheckout(setup: Setup): Promise<string> {
  const head = (await git(setup.target, ["rev-parse", "HEAD"])).trim();
  if (head !== setup.config.baseCommit) {
    throw new Error(`target HEAD ${head} is not the base commit ${setup.config.baseCommit}`);
  }
  if (!(await treeIsClean(setup.target))) {
    throw new Error("target working tree is not clean (git status --porcelain)");
  }
  return head;
}

async function readToolVersions(setup: Setup): Promise<{ java: string[]; maven: string[] }> {
  const javaVersion = await runProcess(javaCommand(), ["-version"], { cwd: setup.work });
  const mavenVersion = await runMaven(setup.target, ["--version"], join(setup.work, "mvn-version.log"));
  if (javaVersion.exitCode !== 0 || mavenVersion.exitCode !== 0) {
    throw new Error("could not read the JDK or Maven version");
  }
  return {
    java: javaVersion.output.split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, 3),
    maven: mavenVersion.output.split(/\r?\n/).filter((l) => l.startsWith("Apache Maven")).slice(0, 1),
  };
}

/** The target's own tests must pass; returns their totals and how long they took. */
async function runTargetTests(setup: Setup): Promise<{ surefire: SurefireTotals; durationMs: number }> {
  say("mvn -B -ntp test");
  const test = await runMaven(setup.target, ["-B", "-ntp", "test"], join(setup.work, "mvn-test.log"));
  const surefire = parseSurefireTotals(test.output);
  if (test.exitCode !== 0 || surefire === null || surefire.failures > 0 || surefire.errors > 0 || surefire.run === 0) {
    throw new Error(
      `mvn test did not pass (exit ${test.exitCode}, surefire ${JSON.stringify(surefire)}); see mvn-test.log in the work directory`,
    );
  }
  return { surefire, durationMs: test.durationMs };
}

/** Resolves the test class path through Maven and returns its dependency entries. */
async function resolveDependencies(setup: Setup): Promise<string[]> {
  say("resolving the test class path");
  const classpathFile = join(setup.work, "test-classpath.txt");
  rmSync(classpathFile, { force: true });
  const resolved = await runMaven(
    setup.target,
    ["-B", "-ntp", "dependency:build-classpath", `-Dmdep.outputFile=${classpathFile}`],
    join(setup.work, "mvn-classpath.log"),
  );
  if (resolved.exitCode !== 0 || !existsSync(classpathFile)) {
    throw new Error("dependency:build-classpath failed; see mvn-classpath.log in the work directory");
  }
  return readFileSync(classpathFile, "utf8")
    .trim()
    .split(delimiter)
    .filter((entry) => entry !== "");
}

/** The compiled main and test classes of the target; both directories must exist. */
function projectOutputDirs(target: string): string[] {
  const dirs = [join(target, "target", "classes"), join(target, "target", "test-classes")];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      throw new Error(`missing build output ${relative(target, dir)}`);
    }
  }
  return dirs;
}

interface PitJars {
  readonly jars: string[];
  readonly launcherVersion: string | null;
}

/** PIT jars from the local Maven repository, or the coordinates that are missing from it. */
function locatePitJars(config: TargetConfig, dependencies: readonly string[]): PitJars | MavenCoordinate[] {
  const repository = join(homedir(), ".m2", "repository");
  const required: MavenCoordinate[] = pitCoordinates(config);
  let launcherVersion: string | null = null;
  if (classpathArtifactVersion(dependencies, "junit-platform-launcher") === null) {
    const launcher = launcherCoordinate(dependencies);
    if (launcher === null) {
      throw new Error("no junit-platform-engine on the test class path, cannot choose a junit-platform-launcher");
    }
    required.push(launcher);
    launcherVersion = launcher.version;
  }
  const missing = required.filter((c) => !existsSync(localRepositoryJar(repository, c)));
  if (missing.length > 0) {
    return missing;
  }
  return { jars: required.map((c) => localRepositoryJar(repository, c)), launcherVersion };
}

function reportMissingJars(missing: readonly MavenCoordinate[]): void {
  console.error("Missing jars in the local Maven repository. Fetch them with:");
  for (const c of missing) {
    console.error(`  ${dependencyGetCommand(c)}`);
  }
}

interface PitInputs {
  readonly projectOutput: readonly string[];
  readonly dependencies: readonly string[];
  readonly pitJars: readonly string[];
}

/** One PIT run with the settings of the target config. The report is parsed strictly. */
async function runPit(setup: Setup, inputs: PitInputs, run: number): Promise<RunInput> {
  const reportDir = join(setup.work, `pit-run-${run}`);
  rmSync(reportDir, { recursive: true, force: true });
  mkdirSync(reportDir, { recursive: true });
  say(`PIT run ${run} of ${setup.runCount}`);
  const result = await runProcess(
    javaCommand(),
    [
      `-Djava.io.tmpdir=${setup.tmpDir}`,
      "-classpath",
      inputs.pitJars.join(delimiter),
      "org.pitest.mutationtest.commandline.MutationCoverageReport",
      ...pitArgv({
        config: setup.config,
        sourceDir: join(setup.target, "src", "main", "java"),
        reportDir,
        tmpDir: setup.tmpDir,
        classPath: [...inputs.projectOutput, ...inputs.dependencies, ...inputs.pitJars],
      }),
    ],
    {
      cwd: setup.target,
      env: pitEnvironment(process.env, setup.tmpDir),
      logFile: join(setup.work, `pit-run-${run}.log`),
    },
  );
  const reportFile = join(reportDir, "mutations.xml");
  if (result.exitCode !== 0 || !existsSync(reportFile)) {
    throw new Error(`PIT run ${run} failed (exit ${result.exitCode}); see pit-run-${run}.log in the work directory`);
  }
  const bytes = readFileSync(reportFile);
  const report = parseMutationsXml(bytes.toString("utf8"));
  if (report.mutations.length === 0) {
    throw new Error(`PIT run ${run} produced a report with no mutations`);
  }
  return {
    run,
    durationMs: result.durationMs,
    reportSha256: createHash("sha256").update(bytes).digest("hex"),
    report,
  };
}

/** Writes the evidence file, refusing text that holds a local absolute path. */
function writeEvidence(setup: Setup, evidence: ReturnType<typeof buildBaselineEvidence>, now: Date): void {
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  const leaks = findForbiddenStrings(text, [setup.target, setup.work, homedir(), repositoryRoot()]);
  if (leaks.length > 0) {
    throw new Error("evidence would contain local absolute paths; not written");
  }
  const outDir = join(repositoryRoot(), "evidence", "pit");
  mkdirSync(outDir, { recursive: true });
  const name = `${timestampForFile(now)}-baseline.json`;
  writeFileSync(join(outDir, name), text, { flag: "wx" });
  say(`wrote evidence/pit/${name}`);
}

function summarize(evidence: ReturnType<typeof buildBaselineEvidence>, cleanAfter: boolean): void {
  for (const r of evidence.runs) {
    say(
      `run ${r.run}: ${r.mutationCount} mutations in ${Math.round(r.durationMs / 1000)}s, ` +
        `${r.mutatorsObserved.length} mutator classes, digest ${r.digest.slice(0, 12)}`,
    );
  }
  if (!cleanAfter) {
    say("FAIL: the target working tree changed");
  }
  if (!evidence.stable) {
    say("FAIL: runs are not stable (see comparisons in the evidence file)");
  }
}

async function main(): Promise<number> {
  const setup = readSetup();
  const head = await checkTargetCheckout(setup);
  const tools = await readToolVersions(setup);
  const test = await runTargetTests(setup);
  const dependencies = await resolveDependencies(setup);
  const projectOutput = projectOutputDirs(setup.target);

  const located = locatePitJars(setup.config, dependencies);
  if (Array.isArray(located)) {
    reportMissingJars(located);
    return 2;
  }
  const runs: RunInput[] = [];
  for (let run = 1; run <= setup.runCount; run += 1) {
    runs.push(await runPit(setup, { projectOutput, dependencies, pitJars: located.jars }, run));
  }

  // The target must be untouched, then compare.
  const cleanAfter = await treeIsClean(setup.target);
  const now = new Date();
  const evidence = buildBaselineEvidence({
    generatedAt: now.toISOString(),
    config: setup.config,
    tools: { ...tools, node: process.version, junitPlatformLauncher: located.launcherVersion },
    target: { headCommit: head, treeCleanBefore: true, treeCleanAfter: cleanAfter },
    mavenTest: test,
    runs,
  });
  writeEvidence(setup, evidence, now);
  summarize(evidence, cleanAfter);
  return baselineAccepted(evidence) ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
