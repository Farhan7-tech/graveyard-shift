/**
 * Scout/Mutator baseline: run the target's tests, then PIT N times with identical settings, compare the runs
 * and write evidence/pit/<UTC timestamp>-baseline.json. Spawning lives here; all logic lives in src/pit.
 *
 *   npx tsx scripts/pit-baseline.ts --target <checkout> --work <dir outside AppData> --runs 2
 *
 * The target is never modified. Exit codes: 0 stable and clean, 1 unstable, changed tree or a failed step,
 * 2 usage error or missing prerequisite.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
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
} from "../src/pit/maven.js";
import { parseMutationsXml } from "../src/pit/parse.js";
import { parseTargetConfig } from "../src/pit/target.js";

class UsageError extends Error {}

interface ProcessResult {
  readonly exitCode: number | null;
  readonly output: string;
  readonly durationMs: number;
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

/**
 * On Windows mvn is mvn.cmd and Node refuses to spawn a batch file without a shell. Start Maven the way
 * mvn.cmd does instead: java plus the classworlds launcher, all arguments fixed or plain argv entries.
 */
function mavenInvocation(projectDir: string, args: readonly string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") {
    return { command: "mvn", args: [...args] };
  }
  let home: string | null = null;
  for (const value of [process.env["MAVEN_HOME"], process.env["M2_HOME"]]) {
    if (value && existsSync(join(value, "boot"))) {
      home = value;
      break;
    }
  }
  if (home === null) {
    for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
      if (dir && existsSync(join(dir, "mvn.cmd"))) {
        home = dirname(dir);
        break;
      }
    }
  }
  if (home === null) {
    throw new UsageError("cannot find Maven: set MAVEN_HOME or put mvn.cmd on PATH");
  }
  const jar = readdirSync(join(home, "boot")).find((name) => /^plexus-classworlds-.*\.jar$/.test(name));
  if (jar === undefined || !existsSync(join(home, "bin", "m2.conf"))) {
    throw new UsageError("Maven installation lacks boot/plexus-classworlds-*.jar or bin/m2.conf");
  }
  return {
    command: javaCommand(),
    args: mavenLauncherArgv({ mavenHome: home, classworldsJar: join(home, "boot", jar), projectDir, args }),
  };
}

function runMaven(projectDir: string, args: readonly string[], logFile: string): Promise<ProcessResult> {
  const invocation = mavenInvocation(projectDir, args);
  return runProcess(invocation.command, invocation.args, { cwd: projectDir, logFile });
}

async function git(target: string, args: readonly string[]): Promise<string> {
  const result = await runProcess("git", ["-C", target, ...args], { cwd: target });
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
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      work: { type: "string" },
      runs: { type: "string", default: "2" },
    },
  });
  if (!values.target || !values.work) {
    throw new UsageError("usage: pit-baseline --target <dir> --work <dir outside AppData> --runs 2");
  }
  const runCount = Number(values.runs);
  if (!Number.isInteger(runCount) || runCount < 2 || runCount > 10) {
    throw new UsageError("--runs must be an integer from 2 to 10 (stability needs at least two runs)");
  }
  const target = resolve(values.target);
  const work = resolve(values.work);
  const problem = workDirProblem(work);
  if (problem !== null) {
    throw new UsageError(problem);
  }
  const fromTarget = relative(target, work);
  if (!(fromTarget === ".." || fromTarget.startsWith(`..${sep}`) || isAbsolute(fromTarget))) {
    throw new UsageError("--work must be outside the target checkout");
  }
  if (!existsSync(join(target, "pom.xml"))) {
    throw new UsageError("--target is not a Maven checkout (no pom.xml)");
  }

  const config = parseTargetConfig(JSON.parse(readFileSync(join(repositoryRoot(), "config", "target.json"), "utf8")));
  const tmpDir = join(work, "tmp");
  mkdirSync(tmpDir, { recursive: true });

  // 1. The target must be exactly the pinned base and clean.
  const head = (await git(target, ["rev-parse", "HEAD"])).trim();
  if (head !== config.baseCommit) {
    throw new Error(`target HEAD ${head} is not the base commit ${config.baseCommit}`);
  }
  const cleanBefore = await treeIsClean(target);
  if (!cleanBefore) {
    throw new Error("target working tree is not clean (git status --porcelain)");
  }

  // 2. Tool versions.
  const javaVersion = await runProcess(javaCommand(), ["-version"], { cwd: work });
  const mavenVersion = await runMaven(target, ["--version"], join(work, "mvn-version.log"));
  if (javaVersion.exitCode !== 0 || mavenVersion.exitCode !== 0) {
    throw new Error("could not read the JDK or Maven version");
  }
  const javaLines = javaVersion.output.split(/\r?\n/).filter((l) => l.trim() !== "").slice(0, 3);
  const mavenLines = mavenVersion.output.split(/\r?\n/).filter((l) => l.startsWith("Apache Maven")).slice(0, 1);

  // 3. The target's own tests.
  say("mvn -B -ntp test");
  const test = await runMaven(target, ["-B", "-ntp", "test"], join(work, "mvn-test.log"));
  const surefire = parseSurefireTotals(test.output);
  if (test.exitCode !== 0 || surefire === null || surefire.failures > 0 || surefire.errors > 0 || surefire.run === 0) {
    throw new Error(`mvn test did not pass (exit ${test.exitCode}, surefire ${JSON.stringify(surefire)}); see mvn-test.log in --work`);
  }

  // 4. Test class path.
  say("resolving the test class path");
  const classpathFile = join(work, "test-classpath.txt");
  rmSync(classpathFile, { force: true });
  const resolved = await runMaven(
    target,
    ["-B", "-ntp", "dependency:build-classpath", `-Dmdep.outputFile=${classpathFile}`],
    join(work, "mvn-classpath.log"),
  );
  if (resolved.exitCode !== 0 || !existsSync(classpathFile)) {
    throw new Error("dependency:build-classpath failed; see mvn-classpath.log in --work");
  }
  const dependencies = readFileSync(classpathFile, "utf8")
    .trim()
    .split(delimiter)
    .filter((entry) => entry !== "");
  const projectOutput = [join(target, "target", "classes"), join(target, "target", "test-classes")];
  for (const dir of projectOutput) {
    if (!existsSync(dir)) {
      throw new Error(`missing build output ${relative(target, dir)}`);
    }
  }

  // 5. PIT jars from the local Maven repository.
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
    console.error("Missing jars in the local Maven repository. Fetch them with:");
    for (const c of missing) {
      console.error(`  ${dependencyGetCommand(c)}`);
    }
    return 2;
  }
  const pitJars = required.map((c) => localRepositoryJar(repository, c));

  // 6. PIT, the requested number of times, identical settings.
  const runs: RunInput[] = [];
  for (let run = 1; run <= runCount; run += 1) {
    const reportDir = join(work, `pit-run-${run}`);
    rmSync(reportDir, { recursive: true, force: true });
    mkdirSync(reportDir, { recursive: true });
    say(`PIT run ${run} of ${runCount}`);
    const result = await runProcess(
      javaCommand(),
      [
        `-Djava.io.tmpdir=${tmpDir}`,
        "-classpath",
        pitJars.join(delimiter),
        "org.pitest.mutationtest.commandline.MutationCoverageReport",
        ...pitArgv({
          config,
          sourceDir: join(target, "src", "main", "java"),
          reportDir,
          tmpDir,
          classPath: [...projectOutput, ...dependencies, ...pitJars],
        }),
      ],
      { cwd: target, env: pitEnvironment(process.env, tmpDir), logFile: join(work, `pit-run-${run}.log`) },
    );
    const reportFile = join(reportDir, "mutations.xml");
    if (result.exitCode !== 0 || !existsSync(reportFile)) {
      throw new Error(`PIT run ${run} failed (exit ${result.exitCode}); see pit-run-${run}.log in --work`);
    }
    const bytes = readFileSync(reportFile);
    const report = parseMutationsXml(bytes.toString("utf8"));
    if (report.mutations.length === 0) {
      throw new Error(`PIT run ${run} produced a report with no mutations`);
    }
    runs.push({
      run,
      durationMs: result.durationMs,
      reportSha256: createHash("sha256").update(bytes).digest("hex"),
      report,
    });
  }

  // 7. The target must be untouched, then compare.
  const cleanAfter = await treeIsClean(target);
  const now = new Date();
  const evidence = buildBaselineEvidence({
    generatedAt: now.toISOString(),
    config,
    tools: { java: javaLines, maven: mavenLines, node: process.version, junitPlatformLauncher: launcherVersion },
    target: { headCommit: head, treeCleanBefore: cleanBefore, treeCleanAfter: cleanAfter },
    mavenTest: { durationMs: test.durationMs, surefire },
    runs,
  });
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  const leaks = findForbiddenStrings(text, [target, work, homedir(), repositoryRoot()]);
  if (leaks.length > 0) {
    throw new Error("evidence would contain local absolute paths; not written");
  }
  const outDir = join(repositoryRoot(), "evidence", "pit");
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `${timestampForFile(now)}-baseline.json`);
  writeFileSync(outFile, text, { flag: "wx" });
  say(`wrote evidence/pit/${timestampForFile(now)}-baseline.json`);
  for (const r of evidence.runs) {
    say(`run ${r.run}: ${r.mutationCount} mutations in ${Math.round(r.durationMs / 1000)}s, digest ${r.digest.slice(0, 12)}`);
  }
  if (!cleanAfter) {
    say("FAIL: the target working tree changed");
  }
  if (!evidence.stable) {
    say("FAIL: runs are not stable (see comparisons in the evidence file)");
  }
  return baselineAccepted(evidence) ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
