import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classpathArtifactVersion,
  coordinateString,
  dependencyGetCommand,
  launcherCoordinate,
  localRepositoryJar,
  mavenLauncherArgv,
  parseSurefireTotals,
  pitArgv,
  pitCoordinates,
  pitEnvironment,
  workDirProblem,
} from "../../src/pit/maven.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { readFileSync } from "node:fs";

const config = parseTargetConfig(JSON.parse(readFileSync("config/target.json", "utf8")));

describe("parseSurefireTotals", () => {
  const output = [
    "[INFO] Tests run: 10, Failures: 0, Errors: 0, Skipped: 1, Time elapsed: 0.5 s -- in a.B",
    "[INFO] Tests run: 3299, Failures: 1, Errors: 2, Skipped: 3",
    "[INFO] BUILD SUCCESS",
  ].join("\r\n");

  it("returns the final summary line, not a per-class line", () => {
    expect(parseSurefireTotals(output)).toEqual({ run: 3299, failures: 1, errors: 2, skipped: 3 });
  });

  it("uses the last summary when there are several modules", () => {
    expect(parseSurefireTotals(`${output}\n[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n`)?.run).toBe(5);
  });

  it("returns null when there is no summary", () => {
    expect(parseSurefireTotals("[INFO] BUILD FAILURE")).toBeNull();
    expect(
      parseSurefireTotals("Tests run: 1, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 1 s -- in a.B"),
    ).toBeNull();
  });
});

describe("local repository", () => {
  it("builds the jar path and the exact dependency:get command", () => {
    const [pitest] = pitCoordinates(config);
    expect(pitest).toBeDefined();
    if (pitest === undefined) {
      return;
    }
    expect(localRepositoryJar("repo", pitest)).toBe(join("repo", "org", "pitest", "pitest", "1.31.0", "pitest-1.31.0.jar"));
    expect(dependencyGetCommand(pitest)).toBe("mvn dependency:get -Dartifact=org.pitest:pitest:1.31.0");
  });

  it("lists the PIT jars with the configured versions", () => {
    expect(pitCoordinates(config).map(coordinateString)).toEqual([
      "org.pitest:pitest:1.31.0",
      "org.pitest:pitest-entry:1.31.0",
      "org.pitest:pitest-command-line:1.31.0",
      "org.pitest:pitest-html-report:1.31.0",
      "org.pitest:pitest-junit5-plugin:1.2.3",
      "org.apache.commons:commons-text:1.14.0",
      "org.apache.commons:commons-lang3:3.18.0",
    ]);
  });
});

describe("junit-platform-launcher selection", () => {
  const cp = [
    join("repo", "org", "junit", "platform", "junit-platform-engine", "1.14.4", "junit-platform-engine-1.14.4.jar"),
    "/r/junit-jupiter-api-5.14.4.jar",
  ];

  it("finds an artifact version on a class path of either separator style", () => {
    expect(classpathArtifactVersion(cp, "junit-platform-engine")).toBe("1.14.4");
    expect(classpathArtifactVersion(["C:\\r\\junit-platform-engine-1.14.4.jar"], "junit-platform-engine")).toBe("1.14.4");
    expect(classpathArtifactVersion(cp, "junit-platform-launcher")).toBeNull();
  });

  it("does not match a longer artifact name", () => {
    expect(classpathArtifactVersion(["/r/my-junit-platform-engine-1.0.jar"], "junit-platform-engine")).toBeNull();
  });

  it("takes the launcher version from the engine", () => {
    expect(launcherCoordinate(cp)).toEqual({
      groupId: "org.junit.platform",
      artifactId: "junit-platform-launcher",
      version: "1.14.4",
    });
    expect(launcherCoordinate(["/r/x.jar"])).toBeNull();
  });
});

describe("mavenLauncherArgv", () => {
  it("starts the classworlds launcher with fixed arguments and the caller's arguments last", () => {
    const argv = mavenLauncherArgv({
      mavenHome: join("m", "maven"),
      classworldsJar: join("m", "maven", "boot", "cw.jar"),
      projectDir: join("p", "target"),
      args: ["-B", "-ntp", "test"],
    });
    expect(argv.slice(0, 2)).toEqual(["-classpath", join("m", "maven", "boot", "cw.jar")]);
    expect(argv).toContain(`-Dmaven.home=${join("m", "maven")}`);
    expect(argv).toContain(`-Dclassworlds.conf=${join("m", "maven", "bin", "m2.conf")}`);
    expect(argv).toContain(`-Dmaven.multiModuleProjectDirectory=${join("p", "target")}`);
    expect(argv.slice(-4)).toEqual([
      "org.codehaus.plexus.classworlds.launcher.Launcher",
      "-B",
      "-ntp",
      "test",
    ]);
  });
});

describe("pitArgv", () => {
  const input = {
    config,
    sourceDir: "src-main",
    reportDir: "rep",
    tmpDir: "tmpdir",
    classPath: ["a.jar", "b.jar"],
  };

  it("passes the pinned settings with `=` for booleans", () => {
    const argv = pitArgv(input);
    expect(argv).toContain("--fullMutationMatrix=true");
    expect(argv).toContain("--timestampedReports=false");
    const valueOf = (flag: string): string | undefined => argv[argv.indexOf(flag) + 1];
    expect(valueOf("--mutators")).toBe("DEFAULTS");
    expect(valueOf("--threads")).toBe("4");
    expect(valueOf("--outputFormats")).toBe("XML");
    expect(valueOf("--targetTests")).toBe("org.apache.commons.validator.routines.*");
    expect(valueOf("--targetClasses")?.split(",")).toEqual(config.targetClasses);
    expect(valueOf("--classPath")).toBe("a.jar,b.jar");
    expect(valueOf("--jvmArgs")).toBe("-Djava.io.tmpdir=tmpdir");
  });

  it("is identical for identical input", () => {
    expect(pitArgv(input)).toEqual(pitArgv({ ...input }));
  });

  it("refuses a comma in a list entry", () => {
    expect(() => pitArgv({ ...input, classPath: ["a,b.jar"] })).toThrow(/comma/);
    expect(() => pitArgv({ ...input, tmpDir: "a,b" })).toThrow(/comma/);
  });
});

describe("environment and work directory", () => {
  it("points TMP and TEMP at the work directory without mutating the base", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/bin", TMP: "old" };
    const env = pitEnvironment(base, "/w/tmp");
    expect(env).toMatchObject({ PATH: "/bin", TMP: "/w/tmp", TEMP: "/w/tmp", TMPDIR: "/w/tmp" });
    expect(base["TMP"]).toBe("old");
  });

  it("rejects AppData and commas, accepts a plain directory", () => {
    expect(workDirProblem("C:\\Users\\x\\AppData\\Local\\Temp\\w")).toMatch(/AppData/);
    expect(workDirProblem("C:/Users/x/appdata/local/w")).toMatch(/AppData/);
    expect(workDirProblem("C:\\w,x")).toMatch(/comma/);
    expect(workDirProblem("C:\\gs-work")).toBeNull();
  });
});
