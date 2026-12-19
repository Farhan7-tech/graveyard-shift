import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseTargetConfig } from "../../src/pit/target.js";
import {
  BASELINE_OUTPUT_TAR_LIMITS,
  defaultDockerDeps,
  dockerExecutable,
  DOCKER_VARIABLE,
  dockerRunArgv,
  fileOf,
  isolationFlags,
  OUTPUT_TAR_LIMITS,
  parseBaseImage,
  parseStatusJson,
  runPhase,
  spawnRunner,
  MIN_MEMORY_MB,
  validatePhaseArguments,
  VERIFY_CPUS_VARIABLE,
  VERIFY_MEMORY_VARIABLE,
  verifierConfigEnv,
  verifierLimits,
  workTmpfsMb,
  verifierImageHashes,
  verifierImageTag,
  writeTar,
  type DockerDeps,
  type PhaseName,
  type RawRun,
  type RawRunRequest,
  type RunPhaseInput,
  type TarLimits,
} from "../../src/verify/docker.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

const IMAGE = `sha256:${"a".repeat(64)}`;

describe("dockerExecutable", () => {
  it("uses GRAVEYARD_DOCKER when absolute and present, and refuses relative or missing values", () => {
    const path = resolve("fake-docker");
    expect(dockerExecutable({ env: { [DOCKER_VARIABLE]: path }, exists: (p) => p === path })).toBe(path);
    expect(() => dockerExecutable({ env: { [DOCKER_VARIABLE]: "docker" }, exists: () => true })).toThrow(/absolute/);
    expect(() => dockerExecutable({ env: { [DOCKER_VARIABLE]: resolve("nope") }, exists: () => false })).toThrow(/does not exist/);
  });

  it("takes the first fixed location and never searches PATH", () => {
    expect(dockerExecutable({ env: {}, platform: "linux", exists: (p) => p === "/usr/local/bin/docker" })).toBe("/usr/local/bin/docker");
    expect(dockerExecutable({ env: {}, platform: "win32", exists: () => true })).toBe(
      String.raw`C:\Program Files\Docker\Docker\resources\bin\docker.exe`,
    );
    expect(() => dockerExecutable({ env: { PATH: "/bin" }, platform: "linux", exists: () => false })).toThrow(/GRAVEYARD_DOCKER/);
  });
});

describe("the docker run command line", () => {
  it("carries exactly the isolation flags, the image and the job", () => {
    const argv = dockerRunArgv("gs-verify-x", IMAGE, "original", ["FooGraveyardTest"], { cpus: 4, memoryMb: 2500 });
    expect(argv).toEqual([
      "run",
      "--name",
      "gs-verify-x",
      "--rm",
      "-i",
      "--entrypoint",
      "bash",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "512",
      "--memory",
      "2500m",
      "--memory-swap",
      "2500m",
      "--cpus",
      "4",
      "--user",
      "10001",
      "--tmpfs",
      "/work:rw,exec,size=1500m,uid=10001,mode=0700",
      "--tmpfs",
      "/tmp:rw,exec,size=64m",
      "-e",
      "HOME=/work/tmp",
      IMAGE,
      "/opt/verifier/job.sh",
      "original",
      "FooGraveyardTest",
    ]);
    expect(isolationFlags()).not.toContain("--privileged");
    expect(argv.join(" ")).not.toMatch(/docker\.sock|--volume|-v /);
  });

  it("takes the CPU and memory limits from the environment, with the swap limit equal to the memory limit", () => {
    const limits = verifierLimits({ [VERIFY_CPUS_VARIABLE]: "1.5", [VERIFY_MEMORY_VARIABLE]: "3000" }, 2);
    expect(limits).toEqual({ cpus: 1.5, memoryMb: 3000 });
    const flags = isolationFlags(limits);
    expect(flags.slice(flags.indexOf("--memory"), flags.indexOf("--memory") + 4)).toEqual(["--memory", "3000m", "--memory-swap", "3000m"]);
    expect(flags[flags.indexOf("--cpus") + 1]).toBe("1.5");
  });

  it("defaults to at most 4 CPUs and never more than the host has, with the memory limit unchanged", () => {
    expect(verifierLimits({}, 2)).toEqual({ cpus: 2, memoryMb: 2500 });
    expect(verifierLimits({}, 8)).toEqual({ cpus: 4, memoryMb: 2500 });
    expect(verifierLimits({ [VERIFY_CPUS_VARIABLE]: " ", [VERIFY_MEMORY_VARIABLE]: "" }, 1)).toEqual({ cpus: 1, memoryMb: 2500 });
    expect(verifierLimits({}).cpus).toBeLessThanOrEqual(4);
  });

  it.each([
    [VERIFY_CPUS_VARIABLE, "4"],
    [VERIFY_CPUS_VARIABLE, "0"],
    [VERIFY_CPUS_VARIABLE, "0.001"],
    [VERIFY_CPUS_VARIABLE, "-1"],
    [VERIFY_CPUS_VARIABLE, "two"],
    [VERIFY_CPUS_VARIABLE, "1e1"],
    [VERIFY_MEMORY_VARIABLE, "1535"],
    [VERIFY_MEMORY_VARIABLE, "2500.5"],
    [VERIFY_MEMORY_VARIABLE, "2g"],
    [VERIFY_MEMORY_VARIABLE, "99999999"],
  ])("refuses %s=%s instead of clamping it", (name, value) => {
    expect(() => verifierLimits({ [name]: value }, 2)).toThrow(name);
  });

  it("keeps the tmpfs sizes inside the memory limit, whatever the limit is", () => {
    expect(workTmpfsMb(2500)).toBe(1500);
    for (const memoryMb of [MIN_MEMORY_MB, 2000, 2500, 8192]) {
      const flags = isolationFlags({ cpus: 1, memoryMb });
      const work = Number(/^\/work:.*size=(\d+)m/.exec(flags.find((f) => f.startsWith("/work:")) ?? "")?.[1]);
      const tmp = Number(/^\/tmp:.*size=(\d+)m/.exec(flags.find((f) => f.startsWith("/tmp:")) ?? "")?.[1]);
      expect(work).toBeGreaterThan(0);
      expect(work + tmp).toBeLessThanOrEqual(memoryMb - 512);
    }
  });

  it("puts the configured limits into the command line of a phase", () => {
    const argv = dockerRunArgv("n", IMAGE, "suite", [], { cpus: 2, memoryMb: 2048 });
    expect(argv).toContain("2048m");
    expect(argv[argv.indexOf("--cpus") + 1]).toBe("2");
  });

  it("accepts a tag and refuses anything else as an image", () => {
    expect(dockerRunArgv("n", "graveyard-verifier:0123456789ab", "suite", [])).toContain("graveyard-verifier:0123456789ab");
    for (const bad of ["ubuntu", "--privileged", "sha256:abc", "graveyard-verifier:latest", ""]) {
      expect(() => dockerRunArgv("n", bad, "suite", [])).toThrow();
    }
  });

  it("checks the arguments of each phase", () => {
    expect(() => validatePhaseArguments("suite", [])).not.toThrow();
    expect(() => validatePhaseArguments("baseline", [])).not.toThrow();
    expect(() => validatePhaseArguments("pit", ["a.b.C,a.b.D*"])).not.toThrow();
    expect(() => validatePhaseArguments("suite", ["x"])).toThrow();
    expect(() => validatePhaseArguments("original", [])).toThrow();
    expect(() => validatePhaseArguments("original", ["a.b.C"])).toThrow();
    expect(() => validatePhaseArguments("original", ["$(id)"])).toThrow();
    expect(() => validatePhaseArguments("pit", ["--help"])).toThrow();
    expect(() => validatePhaseArguments("pit", ["a b"])).toThrow();
    expect(() => validatePhaseArguments("pit", ["a;b"])).toThrow();
  });

  it("lets the original phase take the new methods to run one by one, and only plain names", () => {
    expect(() => validatePhaseArguments("original", ["FooGraveyardTest", "a"])).not.toThrow();
    expect(() => validatePhaseArguments("original", ["FooGraveyardTest", "first_Case,second2"])).not.toThrow();
    for (const bad of ["", "a,", ",a", "a b", "a;b", "$(id)", "a#b", "1a", "a-b", "a,,b"]) {
      expect(() => validatePhaseArguments("original", ["FooGraveyardTest", bad])).toThrow();
    }
    expect(() => validatePhaseArguments("original", ["FooGraveyardTest", "a", "b"])).toThrow();
    expect(() => validatePhaseArguments("pit", ["a.B", "a"])).toThrow();
    expect(() => validatePhaseArguments("suite", ["a"])).toThrow();
  });
});

describe("parseStatusJson", () => {
  const good = JSON.stringify({ phase: "pit", steps: [{ name: "compile", exitCode: 0, durationMs: 5 }] });

  it("reads steps", () => {
    expect(parseStatusJson(good, "pit")).toEqual([{ name: "compile", exitCode: 0, durationMs: 5 }]);
  });

  it.each([
    ["the wrong phase", JSON.stringify({ phase: "suite", steps: [] })],
    ["an extra field", JSON.stringify({ phase: "pit", steps: [], extra: 1 })],
    ["a missing field", JSON.stringify({ phase: "pit" })],
    ["a repeated step", JSON.stringify({ phase: "pit", steps: [1, 2].map(() => ({ name: "a", exitCode: 0, durationMs: 1 })) })],
    ["a bad exit code", JSON.stringify({ phase: "pit", steps: [{ name: "a", exitCode: -1, durationMs: 1 }] })],
    ["a bad name", JSON.stringify({ phase: "pit", steps: [{ name: "../a", exitCode: 0, durationMs: 1 }] })],
    ["an extra step field", JSON.stringify({ phase: "pit", steps: [{ name: "a", exitCode: 0, durationMs: 1, x: 1 }] })],
    ["not an object", "[]"],
  ])("rejects %s", (_label, text) => {
    expect(() => parseStatusJson(text, "pit")).toThrow();
  });
});

describe("runPhase", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      removeDir(dir);
    }
  });

  function tempOut(): string {
    const dir = makeTempDir("docker");
    dirs.push(dir);
    return join(dir, "out");
  }

  function outputTar(phase: PhaseName, extra: Record<string, string> = {}): Buffer {
    const status = { phase, steps: [{ name: "compile", exitCode: 0, durationMs: 7 }] };
    const files = { "status.json": JSON.stringify(status), "logs/compile.log": "ok\n", ...extra };
    return writeTar(Object.entries(files).map(([path, text]) => ({ path, type: "file", mode: 0o644, data: Buffer.from(text) })));
  }

  function raw(overrides: Partial<RawRun>): RawRun {
    return {
      exitCode: 0,
      signal: null,
      stdout: Buffer.alloc(0),
      stdoutTruncated: false,
      stderr: "",
      timedOut: false,
      spawnError: null,
      durationMs: 5,
      ...overrides,
    };
  }

  function fakeDeps(respond: (request: RawRunRequest) => RawRun): { deps: DockerDeps; calls: RawRunRequest[] } {
    const calls: RawRunRequest[] = [];
    const deps: DockerDeps = {
      ...defaultDockerDeps(),
      executable: () => "/fake/docker",
      uniqueSuffix: () => "abc123",
      run: async (request) => {
        calls.push(request);
        return respond(request);
      },
    };
    return { deps, calls };
  }

  function input(phase: PhaseName, outDir: string, extra: Partial<RunPhaseInput> = {}): RunPhaseInput {
    return { phase, args: [], sourceTar: Buffer.from("source"), imageId: IMAGE, timeoutMs: 1000, outDir, ...extra };
  }

  it("extracts the output archive and returns steps and files", async () => {
    const outDir = tempOut();
    const { deps, calls } = fakeDeps(() => raw({ stdout: outputTar("suite", { "suite/TEST-a.B.xml": "<x/>" }), stderr: "[job] hi\n" }));
    const result = await runPhase(input("suite", outDir), deps);
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") {
      return;
    }
    expect(result.containerName).toBe("gs-verify-suite-abc123");
    expect(result.steps).toEqual([{ name: "compile", exitCode: 0, durationMs: 7 }]);
    expect(result.files.map((f) => f.path).sort()).toEqual(["logs/compile.log", "status.json", "suite/TEST-a.B.xml"]);
    expect(readFileSync(join(outDir, "suite", "TEST-a.B.xml"), "utf8")).toBe("<x/>");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.executable).toBe("/fake/docker");
    expect(calls[0]?.argv[0]).toBe("run");
    expect(calls[0]?.stdin?.length).toBe(6);
  });

  describe("baseline output limits", () => {
    const MIB = 1024 * 1024;
    const small: TarLimits = { maxEntries: 100, maxFileBytes: 2000, maxTotalBytes: 4000, strictNames: true };
    const large: TarLimits = { maxEntries: 100, maxFileBytes: 20_000, maxTotalBytes: 40_000, strictNames: true };

    it("gives the baseline phase larger bounds than the phases that run candidate code", () => {
      expect(OUTPUT_TAR_LIMITS.maxFileBytes).toBe(64 * MIB);
      expect(OUTPUT_TAR_LIMITS.maxTotalBytes).toBe(256 * MIB);
      expect(BASELINE_OUTPUT_TAR_LIMITS).toEqual({
        maxEntries: OUTPUT_TAR_LIMITS.maxEntries,
        maxFileBytes: 768 * MIB,
        maxTotalBytes: 1024 * MIB,
        strictNames: true,
      });
      const deps = defaultDockerDeps();
      expect(deps.limits).toBe(OUTPUT_TAR_LIMITS);
      expect(deps.baselineLimits).toBe(BASELINE_OUTPUT_TAR_LIMITS);
      expect(deps.maxStdoutBytes).toBe(256 * MIB);
      expect(deps.baselineMaxStdoutBytes).toBeGreaterThanOrEqual(1024 * MIB);
    });

    it("accepts an archive above the normal limit only for the baseline phase", async () => {
      const report = "x".repeat(5000);
      const withLimits = (respond: () => RawRun): { deps: DockerDeps; calls: RawRunRequest[] } => {
        const { deps, calls } = fakeDeps(respond);
        return { deps: { ...deps, limits: small, baselineLimits: large, maxStdoutBytes: 7000, baselineMaxStdoutBytes: 70_000 }, calls };
      };

      const baseline = withLimits(() => raw({ stdout: outputTar("baseline", { "pit/mutations.xml": report }) }));
      const accepted = await runPhase(input("baseline", tempOut()), baseline.deps);
      expect(accepted.kind).toBe("completed");
      if (accepted.kind === "completed") {
        expect(fileOf(accepted, "pit/mutations.xml")?.data.toString("utf8")).toBe(report);
      }
      expect(baseline.calls[0]?.maxStdoutBytes).toBe(70_000);

      for (const phase of ["original", "suite", "pit"] as const) {
        const candidate = withLimits(() => raw({ stdout: outputTar(phase, { "pit/mutations.xml": report }) }));
        const rejected = await runPhase(input(phase, tempOut(), { args: { original: ["B"], suite: [] as string[], pit: ["a.B"] }[phase] }), candidate.deps);
        expect(rejected).toMatchObject({ kind: "infrastructure", reason: "malformed-archive" });
        expect(candidate.calls[0]?.maxStdoutBytes).toBe(7000);
      }
    });

    it("still rejects a baseline archive above the baseline limit", async () => {
      const { deps } = fakeDeps(() => raw({ stdout: outputTar("baseline", { "pit/mutations.xml": "x".repeat(25_000) }) }));
      const result = await runPhase(input("baseline", tempOut()), { ...deps, baselineLimits: large });
      expect(result).toMatchObject({ kind: "infrastructure", reason: "malformed-archive" });
    });
  });

  it("reports a timeout as infrastructure and removes the container by name", async () => {
    const { deps, calls } = fakeDeps((request) => (request.argv[0] === "run" ? raw({ timedOut: true, exitCode: null }) : raw({})));
    const result = await runPhase(input("pit", tempOut(), { args: ["a.B"] }), deps);
    expect(result).toMatchObject({ kind: "infrastructure", reason: "timeout", containerName: "gs-verify-pit-abc123" });
    expect(calls.map((c) => c.argv.slice(0, 3))).toEqual([expect.arrayContaining(["run"]), ["rm", "-f", "gs-verify-pit-abc123"]]);
  });

  it.each([
    ["docker missing at run time", { spawnError: { code: "ENOENT", message: "spawn ENOENT" }, exitCode: null }, "docker-missing"],
    ["docker failing to start", { spawnError: { code: "EACCES", message: "denied" }, exitCode: null }, "docker-error"],
    ["out of memory", { exitCode: 137 }, "out-of-memory"],
    ["a daemon error", { exitCode: 125 }, "docker-error"],
    ["a job that failed to start", { exitCode: 70 }, "job-failed"],
    ["too much output", { stdoutTruncated: true, exitCode: null }, "output-too-large"],
  ] as const)("reports %s as infrastructure", async (_label, overrides, reason) => {
    const { deps } = fakeDeps(() => raw({ ...overrides }));
    const result = await runPhase(input("suite", tempOut()), deps);
    expect(result).toMatchObject({ kind: "infrastructure", reason });
  });

  it("reports a missing Docker executable as infrastructure without running anything", async () => {
    const { deps, calls } = fakeDeps(() => raw({}));
    const missing: DockerDeps = {
      ...deps,
      executable: () => {
        throw new Error("Docker was not found");
      },
    };
    const result = await runPhase(input("suite", tempOut()), missing);
    expect(result).toMatchObject({ kind: "infrastructure", reason: "docker-missing" });
    expect(calls).toHaveLength(0);
  });

  it("reports a truncated stream, a hostile archive and a broken status as distinct infrastructure results", async () => {
    const whole = outputTar("suite");
    const cases: Array<[Buffer, string]> = [
      [whole.subarray(0, whole.length - 700), "truncated-stream"],
      [Buffer.alloc(0), "truncated-stream"],
      [Buffer.from("this is not a tar archive".padEnd(2048, "x")), "malformed-archive"],
      [writeTar([{ path: "logs/a.log", type: "file", mode: 0o644, data: Buffer.from("x") }]), "malformed-output"],
      [outputTar("pit"), "malformed-output"],
    ];
    for (const [stdout, reason] of cases) {
      const { deps } = fakeDeps(() => raw({ stdout }));
      const result = await runPhase(input("suite", tempOut()), deps);
      expect(result).toMatchObject({ kind: "infrastructure", reason });
    }
  });

  it("refuses an archive that tries to leave the output directory and writes nothing", async () => {
    const hostile = Buffer.from(outputTar("suite"));
    hostile.fill(0, 0, 100);
    hostile.write("../evil.txt", 0);
    hostile.write("        ", 148);
    let sum = 0;
    for (const byte of hostile.subarray(0, 512)) {
      sum += byte;
    }
    hostile.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    const outDir = tempOut();
    const { deps } = fakeDeps(() => raw({ stdout: hostile }));
    const result = await runPhase(input("suite", outDir), deps);
    expect(result.kind).toBe("infrastructure");
    expect(existsSync(join(outDir, "..", "evil.txt"))).toBe(false);
  });

  it("redacts secrets from what it reports", async () => {
    const { deps } = fakeDeps(() => raw({ exitCode: 70, stderr: "token " + "sk-" + "abcdefghijklmnopqrstuvwxyz0123 leaked" }));
    const result = await runPhase(input("suite", tempOut()), deps);
    expect(result.kind === "infrastructure" ? result.stderrTail : "").not.toContain("sk-" + "abcdefghijklmnop");
  });

  it("rejects bad arguments instead of running", async () => {
    const { deps, calls } = fakeDeps(() => raw({}));
    await expect(runPhase(input("suite", tempOut(), { args: ["x"] }), deps)).rejects.toThrow();
    await expect(runPhase(input("suite", tempOut(), { imageId: "ubuntu" }), deps)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("spawnRunner", () => {
  const node = process.execPath;

  it("captures output and the exit code, and feeds stdin", async () => {
    const script = "process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => { console.error('err'); process.exit(3); });";
    const result = await spawnRunner({
      executable: node,
      argv: ["-e", script],
      stdin: Buffer.from("hello"),
      timeoutMs: 20_000,
      maxStdoutBytes: 1000,
      maxStderrBytes: 1000,
    });
    expect(result.exitCode).toBe(3);
    expect(result.stdout.toString()).toBe("hello");
    expect(result.stderr.trim()).toBe("err");
    expect(result.timedOut).toBe(false);
  });

  it("kills a process that outlives its timeout", async () => {
    const result = await spawnRunner({
      executable: node,
      argv: ["-e", "setTimeout(() => {}, 60000)"],
      stdin: null,
      timeoutMs: 300,
      maxStdoutBytes: 1000,
      maxStderrBytes: 1000,
    });
    expect(result.timedOut).toBe(true);
  });

  it("stops a process that writes too much", async () => {
    const result = await spawnRunner({
      executable: node,
      argv: ["-e", "setInterval(() => process.stdout.write('x'.repeat(5000)), 5)"],
      stdin: null,
      timeoutMs: 20_000,
      maxStdoutBytes: 20_000,
      maxStderrBytes: 1000,
    });
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(20_000);
  });

  it("keeps only the tail of standard error", async () => {
    const result = await spawnRunner({
      executable: node,
      argv: ["-e", "console.error('a'.repeat(5000) + 'END')"],
      stdin: null,
      timeoutMs: 20_000,
      maxStdoutBytes: 1000,
      maxStderrBytes: 100,
    });
    expect(result.stderr.length).toBeLessThanOrEqual(100);
    expect(result.stderr).toContain("END");
  });

  it("reports a program that cannot be started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gs-nope-"));
    mkdirSync(join(dir, "x"), { recursive: true });
    const result = await spawnRunner({
      executable: join(dir, "does-not-exist"),
      argv: [],
      stdin: null,
      timeoutMs: 5000,
      maxStdoutBytes: 1000,
      maxStderrBytes: 1000,
    });
    removeDir(dir);
    expect(result.spawnError?.code).toBe("ENOENT");
  });
});

describe("image inputs", () => {
  const config = parseTargetConfig(JSON.parse(readFileSync("config/target.json", "utf8")));
  const dockerfile = readFileSync("docker/verifier/Dockerfile", "utf8");
  const jobScript = readFileSync("docker/verifier/job.sh", "utf8");

  it("writes the config as single-quoted assignments built only from validated values", () => {
    const text = verifierConfigEnv(config);
    expect(text).toContain("PIT_VERSION='1.31.0'\n");
    expect(text).toContain("FULL_MUTATION_MATRIX='true'\n");
    expect(text).toContain("TARGET_TESTS='org.apache.commons.validator.routines.*'\n");
    expect(text).toContain(`TARGET_CLASSES='${config.targetClasses.join(",")}'\n`);
    expect(() => verifierConfigEnv({ ...config, mutators: "a'b" })).toThrow(/single quote/);
  });

  it("derives the tag from the content of the three files and ignores line endings", () => {
    const a = verifierImageHashes({ dockerfile, jobScript, configEnv: verifierConfigEnv(config) });
    const crlf = verifierImageHashes({
      dockerfile: dockerfile.replaceAll("\n", "\r\n"),
      jobScript: jobScript.replaceAll("\n", "\r\n"),
      configEnv: verifierConfigEnv(config),
    });
    expect(crlf).toEqual(a);
    expect(a.shortHash).toMatch(/^[0-9a-f]{12}$/);
    expect(verifierImageTag(a)).toBe(`graveyard-verifier:${a.shortHash}`);
    const changed = verifierImageHashes({ dockerfile, jobScript: `${jobScript}# x\n`, configEnv: verifierConfigEnv(config) });
    expect(changed.shortHash).not.toBe(a.shortHash);
    const otherConfig = verifierImageHashes({ dockerfile, jobScript, configEnv: verifierConfigEnv({ ...config, threads: 2 }) });
    expect(otherConfig.shortHash).not.toBe(a.shortHash);
  });

  it("requires the base image to be pinned by digest", () => {
    expect(parseBaseImage(dockerfile)).toMatch(/^maven@sha256:[0-9a-f]{64}$/);
    expect(() => parseBaseImage("FROM maven:3.9\n")).toThrow(/digest/);
    expect(() => parseBaseImage("ARG BASE_IMAGE=maven:3.9\n")).toThrow(/digest/);
  });

  it("keeps the Dockerfile and the job script free of secrets and candidate input", () => {
    expect(dockerfile).toMatch(/^USER 10001:10001$/m);
    expect(dockerfile).not.toMatch(/ARG [A-Z_]*(TOKEN|SECRET|KEY|PASSWORD)/);
    expect(dockerfile).not.toMatch(/ENV [A-Z_]*(TOKEN|SECRET|KEY|PASSWORD)/);
    expect(dockerfile).toContain("chmod 0555 /opt/verifier/job.sh");
    expect(jobScript.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(jobScript).toContain("tar --format=ustar -cf - -C \"${OUT}\" . >&3");
  });
});
