import { join } from "node:path";
import type { TargetConfig } from "./target.js";

export interface SurefireTotals {
  readonly run: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
}

/**
 * Surefire prints one summary line without a "Time elapsed" suffix, after the per-class lines.
 * Returns the last such line, or null when the output holds none.
 */
export function parseSurefireTotals(output: string): SurefireTotals | null {
  const pattern = /Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)[ \t]*$/gm;
  let last: RegExpExecArray | null = null;
  for (const match of output.matchAll(pattern)) {
    last = match;
  }
  if (last === null) {
    return null;
  }
  return {
    run: Number(last[1]),
    failures: Number(last[2]),
    errors: Number(last[3]),
    skipped: Number(last[4]),
  };
}

export interface MavenCoordinate {
  readonly groupId: string;
  readonly artifactId: string;
  readonly version: string;
}

/** Jars the PIT command line run needs on its own class path. */
export function pitCoordinates(config: TargetConfig): MavenCoordinate[] {
  const pit = (artifactId: string): MavenCoordinate => ({
    groupId: "org.pitest",
    artifactId,
    version: config.pitVersion,
  });
  return [
    pit("pitest"),
    pit("pitest-entry"),
    pit("pitest-command-line"),
    pit("pitest-html-report"),
    { groupId: "org.pitest", artifactId: "pitest-junit5-plugin", version: config.pitJunit5PluginVersion },
    { groupId: "org.apache.commons", artifactId: "commons-text", version: config.commonsTextVersion },
    { groupId: "org.apache.commons", artifactId: "commons-lang3", version: config.commonsLang3Version },
  ];
}

export function coordinateString(c: MavenCoordinate): string {
  return `${c.groupId}:${c.artifactId}:${c.version}`;
}

/** Path of the jar inside a local Maven repository. */
export function localRepositoryJar(repositoryRoot: string, c: MavenCoordinate): string {
  return join(repositoryRoot, ...c.groupId.split("."), c.artifactId, c.version, `${c.artifactId}-${c.version}.jar`);
}

export function dependencyGetCommand(c: MavenCoordinate): string {
  return `mvn dependency:get -Dartifact=${coordinateString(c)}`;
}

/** Version of `<artifactId>-<version>.jar` among class path entries, or null when no entry matches. */
export function classpathArtifactVersion(entries: readonly string[], artifactId: string): string | null {
  const escaped = artifactId.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const pattern = new RegExp(String.raw`(?:^|[\\/])${escaped}-(\d[^\\/]*)\.jar$`);
  for (const entry of entries) {
    const match = pattern.exec(entry);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return null;
}

/**
 * The pitest-junit5-plugin needs junit-platform-launcher, which the plugin declares as provided and which
 * surefire supplies on its own. Use the version of junit-platform-engine already on the project's class path.
 */
export function launcherCoordinate(testClassPath: readonly string[]): MavenCoordinate | null {
  const engine = classpathArtifactVersion(testClassPath, "junit-platform-engine");
  return engine === null
    ? null
    : { groupId: "org.junit.platform", artifactId: "junit-platform-launcher", version: engine };
}

export interface MavenLauncherInput {
  readonly mavenHome: string;
  readonly classworldsJar: string;
  /** The directory Maven treats as the project base (the target checkout). */
  readonly projectDir: string;
  readonly args: readonly string[];
}

/**
 * Java arguments that start Maven through its classworlds launcher, the same command mvn.cmd builds.
 * Node refuses to spawn .cmd files without a shell, so the launcher is started directly with an argv array.
 */
export function mavenLauncherArgv(input: MavenLauncherInput): string[] {
  const home = input.mavenHome;
  return [
    "-classpath",
    input.classworldsJar,
    `-Dclassworlds.conf=${join(home, "bin", "m2.conf")}`,
    `-Dmaven.home=${home}`,
    `-Dlibrary.jansi.path=${join(home, "lib", "jansi-native")}`,
    `-Dmaven.multiModuleProjectDirectory=${input.projectDir}`,
    "org.codehaus.plexus.classworlds.launcher.Launcher",
    ...input.args,
  ];
}

export interface PitArgvInput {
  readonly config: TargetConfig;
  readonly sourceDir: string;
  readonly reportDir: string;
  /** java.io.tmpdir for the minions. The parent gets it as a JVM property. */
  readonly tmpDir: string;
  readonly classPath: readonly string[];
}

/**
 * Arguments for org.pitest.mutationtest.commandline.MutationCoverageReport. Boolean options use `=` so they
 * bind whether PIT declares them with a required or an optional argument.
 */
export function pitArgv(input: PitArgvInput): string[] {
  const { config } = input;
  const listed: ReadonlyArray<readonly [string, string]> = [
    ["tmpDir", input.tmpDir],
    ["sourceDir", input.sourceDir],
    ...input.classPath.map((entry): readonly [string, string] => ["classPath entry", entry]),
  ];
  for (const [label, value] of listed) {
    if (value.includes(",")) {
      throw new Error(`${label} must not contain a comma because PIT splits list options on commas`);
    }
  }
  return [
    "--reportDir",
    input.reportDir,
    "--targetClasses",
    config.targetClasses.join(","),
    "--targetTests",
    config.targetTests,
    "--sourceDirs",
    input.sourceDir,
    "--classPath",
    input.classPath.join(","),
    "--mutators",
    config.mutators,
    "--outputFormats",
    "XML",
    "--threads",
    String(config.threads),
    `--fullMutationMatrix=${config.fullMutationMatrix}`,
    "--timestampedReports=false",
    "--testPlugin",
    "junit5",
    "--jvmArgs",
    `-Djava.io.tmpdir=${input.tmpDir}`,
  ];
}

/** Environment for the PIT parent: TMP and TEMP point at the work directory (Windows reads them, not java.io.tmpdir). */
export function pitEnvironment(base: NodeJS.ProcessEnv, tmpDir: string): NodeJS.ProcessEnv {
  return { ...base, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir };
}

/** The path of a `--work` directory must not sit under AppData and must not hold characters PIT splits on. */
export function workDirProblem(workDir: string): string | null {
  if (/[\\/]appdata[\\/]/i.test(workDir)) {
    return "work directory must be outside AppData (PIT's Unix domain socket fails there)";
  }
  if (workDir.includes(",")) {
    return "work directory must not contain a comma";
  }
  return null;
}
