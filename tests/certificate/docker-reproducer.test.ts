import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDockerReproducer,
  observeOriginal,
  observePit,
  parsePorcelain,
  requestProblems,
  type DockerReproducerDeps,
} from "../../src/certificate/docker-reproducer.js";
import { ReproduceInfrastructureError, type ReproduceRequest } from "../../src/certificate/reproduce-port.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import {
  readTar,
  SOURCE_TAR_LIMITS,
  type PhaseCompleted,
  type PhaseName,
  type PhaseResult,
  type RawRun,
  type RunPhaseInput,
} from "../../src/verify/docker.js";
import { git, makeTempDir, removeDir } from "../helpers/fixture.js";
import { mutationXml, reportXml } from "../pit/fixtures.js";

const TEST_PATH = "src/test/java/org/example/CalcGraveyardTest.java";
const TEST_CLASS = "CalcGraveyardTest";
const TEST_FQN = `org.example.${TEST_CLASS}`;
const TARGET_CLASS = "org.example.Calc";
const TEST_SOURCE = "package org.example;\n\nclass CalcGraveyardTest {\n}\n";
const IMAGE_ID = `sha256:${"b".repeat(64)}`;
const BASE_DIGEST = `sha256:${"e".repeat(64)}`;
const DOCKERFILE = `ARG BASE_IMAGE=eclipse-temurin@${BASE_DIGEST}\nFROM \${BASE_IMAGE}\n`;
const JOB = "#!/usr/bin/env bash\necho job\n";
const REBUILT_ID = `sha256:${"c".repeat(64)}`;

const CONFIG = parseTargetConfig({
  repository: "https://github.com/example/target",
  upstream: "https://github.com/example/upstream",
  baseCommit: "a".repeat(40),
  pitVersion: "1.15.0",
  pitJunit5PluginVersion: "1.2.1",
  commonsTextVersion: "1.11.0",
  commonsLang3Version: "3.14.0",
  threads: 2,
  fullMutationMatrix: false,
  mutators: "DEFAULTS",
  targetTests: "org.example.*",
  targetClasses: ["org.example.Calc"],
});

function patchFor(path: string, content: string): string {
  const lines = content.split("\n").slice(0, -1);
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function phase(name: PhaseName, steps: ReadonlyArray<[string, number]>, files: Record<string, string>): PhaseCompleted {
  return {
    kind: "completed",
    phase: name,
    containerName: `gs-verify-${name}-test`,
    durationMs: 1,
    steps: steps.map(([step, exitCode]) => ({ name: step, exitCode, durationMs: 1 })),
    files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text), sha256: sha256(text) })),
    stderrTail: "",
  };
}

function surefire(cases: readonly string[], failing = 0): string {
  const body = cases.map((name, i) =>
    i < failing
      ? `<testcase name="${name}" classname="${TEST_FQN}"><failure message="x"/></testcase>`
      : `<testcase name="${name}" classname="${TEST_FQN}"/>`,
  );
  return `<?xml version="1.0"?>\n<testsuite name="${TEST_FQN}" tests="${cases.length}" errors="0" skipped="0" failures="${failing}">\n${body.join("\n")}\n</testsuite>\n`;
}

function originalPhase(cases = ["a()", "b()"], failing = 0): PhaseCompleted {
  const files: Record<string, string> = {};
  const steps: Array<[string, number]> = [["compile", 0]];
  for (const i of [1, 2, 3]) {
    steps.push([`surefire-${i}`, 0]);
    files[`original-${i}/TEST-${TEST_FQN}.xml`] = surefire(cases, failing);
  }
  return phase("original", steps, files);
}

function mutation(index: number, status: string, killingTests = ""): string {
  return mutationXml({
    mutatedClass: TARGET_CLASS,
    indexes: [String(index)],
    status,
    detected: status === "KILLED" ? "true" : "false",
    killingTests,
  });
}

function pitPhase(...mutations: string[]): PhaseCompleted {
  return phase("pit", [["compile", 0], ["pit", 0]], { "pit/mutations.xml": reportXml(mutations, "") });
}

interface Harness {
  readonly request: ReproduceRequest;
  readonly deps: Partial<DockerReproducerDeps>;
  readonly phases: Array<{ input: RunPhaseInput; hasTest: boolean }>;
  readonly dockerCalls: string[][];
  readonly baseTree: string;
}

interface Options {
  imageExists?: boolean;
  tagExists?: boolean;
  patch?: string;
  phaseFor?: (input: RunPhaseInput, hasTest: boolean) => PhaseResult;
  dockerSpawnError?: boolean;
  /** Content of the test file in the final candidate commit; defaults to the patched content. */
  finalContent?: string;
  /** The request names a final candidate commit that does not exist. */
  missingFinal?: boolean;
}

let root: string;

beforeEach(() => {
  root = makeTempDir("repro");
});

afterEach(() => removeDir(root));

function rawRun(exitCode: number, stdout = "", stderr = ""): RawRun {
  return { exitCode, signal: null, stdout: Buffer.from(stdout), stdoutTruncated: false, stderr, timedOut: false, spawnError: null, durationMs: 1 };
}

function makeSourceRepo(finalContent = TEST_SOURCE): { clone: string; commit: string; finalCommit: string } {
  const clone = join(root, "source");
  mkdirSync(join(clone, "src", "main", "java", "org", "example"), { recursive: true });
  mkdirSync(join(clone, "src", "test", "java", "org", "example"), { recursive: true });
  git(root, ["init", "--quiet", clone]);
  writeFileSync(join(clone, "src", "main", "java", "org", "example", "Calc.java"), "package org.example;\npublic class Calc {}\n");
  writeFileSync(join(clone, "src", "test", "java", "org", "example", "CalcTest.java"), "package org.example;\nclass CalcTest {}\n");
  git(clone, ["add", "--all"]);
  git(clone, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base"]);
  const commit = git(clone, ["rev-parse", "HEAD"]);
  // The final candidate commit lives on a side branch, so the working tree and HEAD stay untouched afterwards.
  git(clone, ["checkout", "--quiet", "-b", "final"]);
  writeFileSync(join(clone, TEST_PATH), finalContent);
  git(clone, ["add", "--all"]);
  git(clone, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "final"]);
  const finalCommit = git(clone, ["rev-parse", "HEAD"]);
  git(clone, ["checkout", "--quiet", commit]);
  return { clone, commit, finalCommit };
}

function defaultPhase(input: RunPhaseInput, hasTest: boolean): PhaseResult {
  if (input.phase === "original") return originalPhase();
  return hasTest
    ? pitPhase(mutation(1, "KILLED", `${TEST_FQN}.a()`), mutation(2, "SURVIVED"))
    : pitPhase(mutation(1, "SURVIVED"), mutation(2, "SURVIVED"));
}

function harness(options: Options = {}): Harness {
  const { clone, commit, finalCommit } = makeSourceRepo(options.finalContent);
  const patchPath = join(root, "candidate.patch");
  writeFileSync(patchPath, options.patch ?? patchFor(TEST_PATH, TEST_SOURCE));
  writeFileSync(join(root, "Dockerfile"), DOCKERFILE);
  writeFileSync(join(root, "job.sh"), JOB);
  const workDir = join(root, "work");
  mkdirSync(workDir);
  const request: ReproduceRequest = {
    workDir,
    target: {
      repository: "https://github.com/example/target",
      baseCommit: commit,
      existingClone: clone,
      finalCandidateCommit: options.missingFinal === true ? "f".repeat(40) : finalCommit,
    },
    patchPath,
    testPath: TEST_PATH,
    targetClass: TARGET_CLASS,
    testClassName: TEST_CLASS,
    verifier: {
      dockerfilePath: join(root, "Dockerfile"),
      jobScriptPath: join(root, "job.sh"),
      imageId: IMAGE_ID,
      baseImageDigest: BASE_DIGEST,
      pitVersion: "1.15.0",
      junitPluginVersion: "1.2.1",
      jdk: "21",
      maven: "3.9.9",
      commonsTextVersion: "1.11.0",
      commonsLang3Version: "3.14.0",
      threads: null,
      targetClasses: null,
      targetTests: null,
    },
    mutators: "DEFAULTS",
    commands: [],
    mutations: [],
  };
  const phases: Harness["phases"] = [];
  const dockerCalls: string[][] = [];
  const deps: Partial<DockerReproducerDeps> = {
    runPhase: async (input) => {
      const hasTest = readTar(Buffer.from(input.sourceTar), SOURCE_TAR_LIMITS).some((e) => e.path === TEST_PATH);
      phases.push({ input, hasTest });
      return (options.phaseFor ?? defaultPhase)(input, hasTest);
    },
    docker: async (argv) => {
      dockerCalls.push([...argv]);
      if (options.dockerSpawnError) {
        return { ...rawRun(0), exitCode: null, spawnError: { code: "ENOENT", message: "spawn docker ENOENT" } };
      }
      if (argv[0] === "build") return rawRun(0);
      const reference = argv.at(-1) ?? "";
      const built = existsSync(join(workDir, "verifier-context", "Dockerfile"));
      const known = reference === IMAGE_ID ? options.imageExists === true : options.tagExists === true || built;
      const id = reference === IMAGE_ID ? IMAGE_ID : REBUILT_ID;
      return known ? rawRun(0, `${id}|123|2026-01-01T00:00:00Z|linux|amd64\n`) : rawRun(1, "", "Error response from daemon: No such image: x");
    },
  };
  return { request, deps, phases, dockerCalls, baseTree: git(clone, ["rev-parse", "HEAD:src/main"]) };
}

function reproducer(h: Harness) {
  return createDockerReproducer({ loadConfig: () => CONFIG, deps: h.deps });
}

// Each case makes a real local git repository, clone and archive; that is slow on Windows under load.
describe("docker reproducer", { timeout: 60_000 }, () => {
  it("observes the patched checkout and the three phases with the recorded image", async () => {
    const h = harness({ imageExists: true });
    const observation = await reproducer(h).reproduce(h.request);

    expect(h.phases.map((p) => [p.input.phase, p.input.args, p.hasTest])).toEqual([
      ["pit", [TARGET_CLASS], false],
      ["original", [TEST_CLASS], true],
      ["pit", [TARGET_CLASS], true],
    ]);
    expect(h.phases.every((p) => p.input.imageId === IMAGE_ID)).toBe(true);
    expect(observation.productionTreeHash).toBe(h.baseTree);
    expect(observation.changedFiles).toEqual([TEST_PATH]);
    expect(observation.patchedTestSha256).toBe(sha256(TEST_SOURCE));
    expect(observation.imageId).toBe(IMAGE_ID);
    expect(observation.imageRebuilt).toBe(false);
    expect(observation.original).toEqual({ testsRun: 2, failures: 0, errors: 0, skipped: 0, testNames: ["a()", "b()"] });
    expect(observation.pitWithoutTest.map((m) => m.status)).toEqual(["SURVIVED", "SURVIVED"]);
    expect(observation.pitWithTest.map((m) => m.status)).toEqual(["KILLED", "SURVIVED"]);
    expect(observation.pitWithTest[0]?.killingTests).toEqual([`${TEST_FQN}.a()`]);
    expect(h.dockerCalls.some((call) => call[0] === "build")).toBe(false);
  });

  it("leaves the source repository untouched", async () => {
    const h = harness({ imageExists: true });
    await reproducer(h).reproduce(h.request);
    expect(git(h.request.target.existingClone ?? "", ["status", "--porcelain"])).toBe("");
  });

  it("reports a patch that touches production code as observed, with the changed tree hash", async () => {
    const extra = "src/main/java/org/example/Extra.java";
    const h = harness({ imageExists: true, patch: patchFor(extra, "package org.example;\nclass Extra {}\n") + patchFor(TEST_PATH, TEST_SOURCE) });
    const observation = await reproducer(h).reproduce(h.request);
    expect(observation.productionTreeHash).not.toBe(h.baseTree);
    expect(observation.changedFiles).toEqual([extra, TEST_PATH]);
  });

  it("builds the image from the archived Dockerfile when neither image exists, and says it was rebuilt", async () => {
    const h = harness();
    const observation = await reproducer(h).reproduce(h.request);
    const build = h.dockerCalls.find((call) => call[0] === "build");
    expect(build).toBeDefined();
    expect(build).toContain(`BASE_COMMIT=${h.request.target.baseCommit}`);
    expect(observation.imageRebuilt).toBe(true);
    expect(observation.imageId).toBe(REBUILT_ID);
    const context = join(h.request.workDir, "verifier-context");
    expect(readFileSync(join(context, "Dockerfile"), "utf8")).toBe(DOCKERFILE);
    expect(readFileSync(join(context, "job.sh"), "utf8")).toBe(JOB);
    const entries = readTar(readFileSync(join(context, "target-src.tar")), SOURCE_TAR_LIMITS);
    expect(entries.some((e) => e.path === "src/main/java/org/example/Calc.java")).toBe(true);
  });

  it("reuses a local image of the same content hash without building, but not as the recorded image", async () => {
    const h = harness({ tagExists: true });
    const observation = await reproducer(h).reproduce(h.request);
    expect(h.dockerCalls.some((call) => call[0] === "build")).toBe(false);
    expect(observation.imageRebuilt).toBe(true);
  });

  it("refuses to build when the Dockerfile pins another base image than the certificate", async () => {
    const h = harness();
    const request = { ...h.request, verifier: { ...h.request.verifier, baseImageDigest: `sha256:${"d".repeat(64)}` } };
    await expect(reproducer(h).reproduce(request)).rejects.toThrow(/different base image/);
    expect(h.dockerCalls.some((call) => call[0] === "build")).toBe(false);
  });

  it("rebuilds with the certificate's recorded versions, not the local configuration's, and says what differed", async () => {
    const h = harness();
    const verifier = { ...h.request.verifier, pitVersion: "1.31.0", junitPluginVersion: "1.2.3", commonsTextVersion: null, commonsLang3Version: "3.18.0" };
    const observation = await reproducer(h).reproduce({ ...h.request, verifier, mutators: "STRONGER" });
    const build = h.dockerCalls.find((call) => call[0] === "build") ?? [];
    expect(build).toContain("PIT_VERSION=1.31.0");
    expect(build).toContain("PIT_JUNIT5_PLUGIN_VERSION=1.2.3");
    expect(build).toContain("COMMONS_LANG3_VERSION=3.18.0");
    expect(build).toContain("COMMONS_TEXT_VERSION=1.11.0");
    expect(readFileSync(join(h.request.workDir, "verifier-context", "config.env"), "utf8")).toContain("MUTATORS='STRONGER'");
    const notes = (observation.notes ?? []).join("\n");
    expect(notes).toContain("the local configuration has PIT 1.15.0, the certificate recorded 1.31.0");
    expect(notes).toContain("does not record its commons-text");
    expect(notes).toContain("JDK 21 and Maven 3.9.9");
    // The default request is an older certificate: it records no PIT threads or selection, and the report says so.
    expect(notes).toContain("does not record its PIT threads, targetClasses and targetTests");
  });

  it("rebuilds with the PIT threads, targetClasses and targetTests the certificate recorded", async () => {
    const h = harness();
    const verifier = { ...h.request.verifier, threads: 3, targetClasses: ["org.other.*", "org.other.Thing"], targetTests: "org.other.*" };
    const observation = await reproducer(h).reproduce({ ...h.request, verifier });
    const env = readFileSync(join(h.request.workDir, "verifier-context", "config.env"), "utf8");
    expect(env).toContain("THREADS='3'");
    expect(env).toContain("TARGET_CLASSES='org.other.*,org.other.Thing'");
    expect(env).toContain("TARGET_TESTS='org.other.*'");
    const notes = (observation.notes ?? []).join("\n");
    expect(notes).toContain("the local configuration has PIT threads 2, the certificate recorded 3");
    expect(notes).toContain("targetClasses org.example.Calc, the certificate recorded org.other.*,org.other.Thing");
    expect(notes).not.toContain("does not record its PIT threads");
  });

  it("refuses a recorded selection that is not a valid configuration value", async () => {
    const h = harness();
    const verifier = { ...h.request.verifier, threads: 3, targetClasses: ["a'b"], targetTests: "org.other.*" };
    await expect(reproducer(h).reproduce({ ...h.request, verifier })).rejects.toThrow(/not valid/);
  });

  it("reports the tree of the final candidate commit next to base + the patch", async () => {
    const same = harness({ imageExists: true });
    const observation = await reproducer(same).reproduce(same.request);
    expect(observation.finalCandidateTreeHash).toBe(observation.patchedTreeHash);
  });

  it("reports a different tree when the final candidate commit holds more than base + the patch", async () => {
    const different = harness({ imageExists: true, finalContent: `${TEST_SOURCE}// other\n` });
    const other = await reproducer(different).reproduce(different.request);
    expect(other.finalCandidateTreeHash).not.toBeNull();
    expect(other.finalCandidateTreeHash).not.toBe(other.patchedTreeHash);
  });

  it("reports a final candidate commit it cannot obtain as null, never as equal", async () => {
    const h = harness({ imageExists: true, missingFinal: true });
    const observation = await reproducer(h).reproduce(h.request);
    expect(observation.finalCandidateTreeHash).toBeNull();
  });

  it("reports an infrastructure failure of a phase as could not run", async () => {
    const h = harness({
      imageExists: true,
      phaseFor: (input) => ({ kind: "infrastructure", phase: input.phase, reason: "timeout", message: "too slow", containerName: "c", durationMs: 1, stderrTail: "" }),
    });
    const failure = reproducer(h).reproduce(h.request);
    await expect(failure).rejects.toBeInstanceOf(ReproduceInfrastructureError);
    await expect(failure).rejects.toThrow(/timeout/);
  });

  it("reports Docker being unavailable as could not run", async () => {
    const h = harness({ dockerSpawnError: true });
    await expect(reproducer(h).reproduce(h.request)).rejects.toBeInstanceOf(ReproduceInfrastructureError);
    expect(h.phases).toHaveLength(0);
  });

  it("reports a clone that cannot be made as could not run", async () => {
    const h = harness({ imageExists: true });
    const request = { ...h.request, target: { ...h.request.target, existingClone: join(root, "no-such-clone") } };
    await expect(reproducer(h).reproduce(request)).rejects.toBeInstanceOf(ReproduceInfrastructureError);
    expect(h.phases).toHaveLength(0);
  });

  it("fails, but not as could not run, when the patch does not apply", async () => {
    const h = harness({ imageExists: true, patch: patchFor("src/main/java/org/example/Calc.java", "package org.example;\nclass Other {}\n") });
    const failure = reproducer(h).reproduce(h.request);
    await expect(failure).rejects.not.toBeInstanceOf(ReproduceInfrastructureError);
    await expect(failure).rejects.toThrow();
  });

  it("refuses a request with unsafe values before touching Git or Docker", async () => {
    const h = harness({ imageExists: true });
    const bad = { ...h.request, testPath: "../outside.java", target: { ...h.request.target, baseCommit: "--upload-pack=x" } };
    expect(requestProblems(bad)).toHaveLength(2);
    await expect(reproducer(h).reproduce(bad)).rejects.toThrow(/not valid/);
    expect(h.dockerCalls).toHaveLength(0);
    expect(existsSync(join(h.request.workDir, "checkout"))).toBe(false);
  });

  it("rejects original runs that disagree as flaky", async () => {
    const h = harness({
      imageExists: true,
      phaseFor: (input, hasTest) => {
        if (input.phase !== "original") return hasTest ? pitPhase(mutation(1, "KILLED", TEST_FQN)) : pitPhase(mutation(1, "SURVIVED"));
        const result = originalPhase();
        const files = result.files.map((f) => (f.path.startsWith("original-3/") ? { ...f, data: Buffer.from(surefire(["a()"])) } : f));
        return { ...result, files };
      },
    });
    await expect(reproducer(h).reproduce(h.request)).rejects.toThrow(/flaky/);
  });
});

describe("reading phase results", () => {
  it("sums failures over the runs and keeps the test names sorted", () => {
    const counts = observeOriginal(originalPhase(["b()", "a()"], 1), TEST_CLASS);
    expect(counts).toEqual({ testsRun: 2, failures: 3, errors: 0, skipped: 0, testNames: ["a()", "b()"] });
  });

  it("rejects a compile failure, a missing report, a failed PIT step, an incomplete and an unreadable report", () => {
    const broken = phase("original", [["compile", 1]], { "logs/compile.log": "[ERROR] cannot find symbol\n" });
    expect(() => observeOriginal(broken, TEST_CLASS)).toThrow(/does not compile[\s\S]*cannot find symbol/);
    const noReport = phase("original", [["compile", 0], ["surefire-1", 0], ["surefire-2", 0], ["surefire-3", 0]], {});
    expect(() => observeOriginal(noReport, TEST_CLASS)).toThrow(/expected exactly one/);
    const failedPit = phase("pit", [["compile", 0], ["pit", 1]], { "logs/pit.log": "[ERROR] boom\n" });
    expect(() => observePit(failedPit, "base")).toThrow(/PIT failed/);
    // PIT 1.31 writes partial='true' into complete reports too (reportXml's default), so that alone is accepted.
    const flagged = phase("pit", [["compile", 0], ["pit", 0]], { "pit/mutations.xml": reportXml([mutation(1, "KILLED", "t")]) });
    expect(observePit(flagged, "base")).toHaveLength(1);
    const unfinished = phase("pit", [["compile", 0], ["pit", 0]], {
      "pit/mutations.xml": reportXml([mutation(1, "KILLED", "t"), mutation(2, "NOT_STARTED")]),
    });
    expect(() => observePit(unfinished, "base")).toThrow(/incomplete/);
    const empty = phase("pit", [["compile", 0], ["pit", 0]], { "pit/mutations.xml": reportXml([]) });
    expect(() => observePit(empty, "base")).toThrow(/no mutations/);
    const unreadable = phase("pit", [["compile", 0], ["pit", 0]], { "pit/mutations.xml": "<mutations><mutation/></mutations>" });
    expect(() => observePit(unreadable, "base")).toThrow(/cannot be read/);
  });

  it("takes both sides of a rename from git status", () => {
    const raw = ["?? src/test/java/A.java", " M src/test/java/B.java", "R  new.txt", "old.txt", ""].join("\0");
    expect(parsePorcelain(raw)).toEqual(["new.txt", "old.txt", "src/test/java/A.java", "src/test/java/B.java"]);
  });
});
