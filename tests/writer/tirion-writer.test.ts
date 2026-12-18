import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestBrief } from "../../src/contracts.js";
import {
  ALLOWED_TOOLS,
  buildPrompt,
  buildSettingsToml,
  extractSettingsSections,
  permissionsToml,
  readDenyRules,
  sanitizeToolEvent,
  SENSITIVE_READS,
  SettingsError,
  testClassNameFor,
  testPathFor,
  tirionExecutable,
  userSettingsPath,
  writeTest,
  type TirionRunner,
  type TirionRunSpec,
  type WriteTestInput,
  type WriterToolEvent,
} from "../../src/writer/tirion-writer.js";
import { roundFeedback } from "../../src/pipeline/nodes.js";
import { CLUSTER, TEST_CLASS, TEST_PATH } from "../certificate/fixture.js";
import { git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";

// Every writeTest call makes real git worktrees; a few of them in one test can pass the 5 second default on Windows.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const USER_SETTINGS = [
  "schema_version = 3",
  "",
  "[tui]",
  'theme = "dark"',
  "",
  "[permissions]",
  'access = "auto"',
  'allow = ["Bash(*)"]',
  "",
  "[provider_profiles]",
  "",
  "[provider_profiles.anthropic]",
  'service = "anthropic"',
  "",
  "[provider_profiles.anthropic.authentication.primary]",
  'source = "keychain"',
  'scope = "user"',
  "",
  "[model_profiles.writer]",
  'base_model = "writer-model"',
  'provider_profile = "anthropic"',
  "",
  "[roles]",
  'build = "writer"',
  "",
  "[traces]",
  "uploads_enabled = true",
  "",
].join("\n");

const BRIEF: TestBrief = {
  clusterId: CLUSTER.id,
  decision: "write",
  deferReason: null,
  behaviorAtRisk: "Boundary at ten",
  contract: [{ sourceId: "src-1", quote: "true when the value is at least 10", location: "Calc.atLeastTen Javadoc" }],
  mutationAssessments: CLUSTER.mutations.map((m) => ({ key: m.key, assessment: "distinguishable" as const, reason: "boundary" })),
  suggestedCases: [{ input: "10", expected: "true", rationale: "boundary" }],
};

const TEST_FILE = `package org.example;\n\nclass ${TEST_CLASS} {}\n`;

let root: string;
let repo: string;
let baseCommit: string;
let attempt = 0;

beforeEach(() => {
  root = makeTempDir("writer");
  repo = join(root, "target");
  makeRepo(repo);
  mkdirSync(join(repo, "src", "main", "java"), { recursive: true });
  writeFileSync(join(repo, "src", "main", "java", "Calc.java"), "class Calc {}\n");
  writeFileSync(join(repo, "pom.xml"), "<project/>\n");
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base"]);
  baseCommit = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(root, "user-settings.toml"), USER_SETTINGS);
});

afterEach(() => removeDir(root));

function resultFileOf(spec: TirionRunSpec): string {
  const index = spec.args.indexOf("--result-file");
  return spec.args[index + 1] ?? "";
}

const RESULT = {
  session_id: "sess_abc",
  configured_model: "writer-model",
  outcome: { status: "completed" },
  usage: { session: { estimated_usd_micros: 123456, provider_requests: [{ served_model: "writer-model" }, { served_model: "small-model" }] } },
};

interface Fake {
  readonly runner: TirionRunner;
  readonly specs: TirionRunSpec[];
}

function fake(behave: (spec: TirionRunSpec) => void, options: { result?: unknown; exitCode?: number | null; timedOut?: boolean; stderr?: string; lines?: string[] } = {}): Fake {
  const specs: TirionRunSpec[] = [];
  const runner: TirionRunner = async (spec) => {
    specs.push(spec);
    behave(spec);
    const result = options.result === undefined ? RESULT : options.result;
    if (result !== null) writeFileSync(resultFileOf(spec), JSON.stringify(result));
    (options.lines ?? []).forEach((l) => spec.onStdoutLine(l));
    return { exitCode: options.exitCode ?? 0, timedOut: options.timedOut ?? false, stderr: options.stderr ?? "", spawnError: null };
  };
  return { runner, specs };
}

function createTest(spec: TirionRunSpec, content = TEST_FILE): void {
  const file = join(spec.cwd, ...TEST_PATH.split("/"));
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

function inputFor(runner: TirionRunner, extra: Partial<WriteTestInput> = {}): WriteTestInput {
  attempt += 1;
  return {
    itemId: "wi_1",
    targetRepo: repo,
    baseCommit,
    cluster: CLUSTER,
    brief: BRIEF,
    previousContent: null,
    feedback: [],
    round: 1,
    attemptDir: join(root, `attempt-${attempt}`),
    runner,
    tirionPath: "C:\\fake\\tirion.exe",
    userSettingsPath: join(root, "user-settings.toml"),
    env: {
      PATH: "x",
      HOME: "/home/x",
      TIRION_CREDENTIAL_TEST: "credential",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
      ANTHROPIC_API_KEY: "dropped",
      GITHUB_TOKEN: "dropped",
      SONAR_TOKEN: "dropped",
    },
    ...extra,
  };
}

vi.setConfig({ testTimeout: 60_000 });

describe("writeTest: success", () => {
  it("returns the one new file as a candidate with a cost record and cleans up the checkout", async () => {
    const f = fake((spec) => createTest(spec));
    const input = inputFor(f.runner);
    const result = await writeTest(input);
    if (!result.ok) throw new Error(`${result.kind}: ${result.reason}`);
    expect(result.candidate).toMatchObject({
      clusterId: CLUSTER.id,
      className: CLUSTER.className,
      testPath: TEST_PATH,
      testClassName: TEST_CLASS,
      content: TEST_FILE,
      baseCommit,
      previousContent: null,
      round: 1,
      tirionSessionId: "sess_abc",
    });
    expect(result.candidate.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.changedFiles).toEqual([TEST_PATH]);
    expect(result.cost).toMatchObject({
      agent: "writer",
      item: "wi_1",
      provider: "tirion",
      configuredModel: "writer-model",
      servedModels: ["small-model", "writer-model"],
      sessionId: "sess_abc",
      costUsd: 0.123456,
      costSource: "local_estimate",
      outcome: "ok",
    });
    expect(existsSync(join(input.attemptDir, "checkout"))).toBe(false);
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
    expect(existsSync(join(input.attemptDir, "tirion-result.json"))).toBe(true);
    expect(readFileSync(join(input.attemptDir, "candidate-test.java"), "utf8")).toBe(TEST_FILE);
  });

  it("runs Tirion with the restricted flags, a closed prompt file, the settings override and no ANTHROPIC_BASE_URL", async () => {
    const f = fake((spec) => createTest(spec));
    const input = inputFor(f.runner, { timeoutSeconds: 321, maxModelRequests: 7 });
    await writeTest(input);
    const spec = f.specs[0];
    if (spec === undefined) throw new Error("runner not called");
    const args = [...spec.args];
    expect(args.slice(0, 6)).toEqual(["--access", "manual", "--prompt-permission-mode", "fail-on-ask", "--no-subagents", "--no-memory-auto-save"]);
    for (const tool of ALLOWED_TOOLS) {
      const at = args.indexOf(tool);
      expect(args[at - 1]).toBe("--allow-tool");
    }
    expect(args).not.toContain("shell");
    expect(args[args.indexOf("--format") + 1]).toBe("jsonl");
    expect(args[args.indexOf("--timeout") + 1]).toBe("321");
    expect(args[args.indexOf("--max-model-requests") + 1]).toBe("7");
    expect(args[args.indexOf("--prompt") + 1]).toBe(`@${join(input.attemptDir, "prompt.md")}`);
    expect(spec.cwd).toBe(join(input.attemptDir, "checkout"));
    // Only the allowlisted environment reaches Tirion: its home and path, its own credential, never anyone else's.
    expect(spec.env).toEqual({
      PATH: "x",
      HOME: "/home/x",
      TIRION_CREDENTIAL_TEST: "credential",
      TIRION_SETTINGS_PATH: join(input.attemptDir, "tirion-settings.toml"),
    });
    expect(spec.timeoutMs).toBeGreaterThan(321_000);
  });

  it("writes a settings file outside the checkout that allows exactly one path", async () => {
    const f = fake((spec) => createTest(spec));
    const input = inputFor(f.runner);
    await writeTest(input);
    const settings = readFileSync(join(input.attemptDir, "tirion-settings.toml"), "utf8");
    expect(settings).toContain("[provider_profiles.anthropic.authentication.primary]");
    expect(settings).toContain("[model_profiles.writer]");
    expect(settings).toContain("[roles]");
    expect(settings).not.toContain("[tui]");
    expect(settings).not.toContain("[traces]");
    expect(settings).not.toContain('allow = ["Bash(*)"]');
    expect(settings).toContain('[permissions]\naccess = "manual"');
    expect(settings).toContain(`allow = ["Edit(${TEST_PATH})"]`);
    expect(settings).toContain('deny = ["Bash(*)", "Edit(src/main/**)", "Edit(pom.xml)", "Net(*)", "WebFetch(*)", ');
    expect(settings.match(/^access =/gm)).toHaveLength(1);
  });

  it("denies reads of credential locations, Tirion's own configuration and the run's settings file", async () => {
    const f = fake((spec) => createTest(spec));
    const input = inputFor(f.runner);
    await writeTest(input);
    const settings = readFileSync(join(input.attemptDir, "tirion-settings.toml"), "utf8");
    const deny = /^deny = \[(.*)\]$/m.exec(settings)?.[1] ?? "";
    for (const rule of ["Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.gnupg/**)", "Read(~/.config/**)", "Read(~/.git-credentials)"]) {
      expect(deny).toContain(`"${rule}"`);
    }
    expect(deny).toContain(`"Read(${root.replaceAll("\\", "/")}/**)"`);
    expect(deny).toContain(`"Read(${join(input.attemptDir, "tirion-settings.toml").replaceAll("\\", "/")})"`);
    // The checkout itself stays readable: no rule covers the attempt directory as a whole.
    expect(deny).not.toContain(`Read(${input.attemptDir.replaceAll("\\", "/")}/**)`);
  });

  it("places the previous content before the run and requires a real change", async () => {
    const previous = `package org.example;\n\nclass ${TEST_CLASS} { /* earlier */ }\n`;
    let seen = "";
    const f = fake((spec) => {
      seen = readFileSync(join(spec.cwd, ...TEST_PATH.split("/")), "utf8");
      createTest(spec, `${previous}// new test\n`);
    });
    const result = await writeTest(inputFor(f.runner, { previousContent: previous, round: 2 }));
    expect(seen).toBe(previous);
    if (!result.ok) throw new Error(result.reason);
    expect(result.candidate.previousContent).toBe(previous);
    expect(result.candidate.round).toBe(2);

    const unchanged = fake(() => undefined);
    const again = await writeTest(inputFor(unchanged.runner, { previousContent: previous }));
    expect(again).toMatchObject({ ok: false, kind: "no_change" });
  });

  it("gives the prompt the cluster, the brief, the rules and only the failure reasons as feedback", async () => {
    const f = fake((spec) => createTest(spec));
    const input = inputFor(f.runner, { feedback: ["policy: sleep is not allowed"], round: 2 });
    await writeTest(input);
    const prompt = readFileSync(join(input.attemptDir, "prompt.md"), "utf8");
    expect(prompt).toContain("org.example.Calc");
    expect(prompt).toContain("Boundary at ten");
    expect(prompt).toContain("true when the value is at least 10");
    expect(prompt).toContain("sleep is not allowed");
    expect(prompt).toContain("You cannot run anything");
    expect(prompt).toContain(TEST_PATH);
  });

  it("forwards sanitized tool events and survives a throwing listener", async () => {
    const secret = ["sk", "ant", "A1b2C3d4E5F6g7H8i9J0"].join("-");
    const lines = [
      JSON.stringify({ type: "tool_call", tool: "write_file", arguments: { path: TEST_PATH, content: `// key ${secret}\nclass X {}` } }),
      JSON.stringify({ type: "tool_call", tool: "shell", arguments: { command: "rm -rf /" } }),
      "not json",
      JSON.stringify({ type: "message", text: "hello" }),
    ];
    const f = fake((spec) => createTest(spec), { lines });
    const events: WriterToolEvent[] = [];
    const result = await writeTest(
      inputFor(f.runner, {
        onEvent: (e) => {
          events.push(e);
          throw new Error("display broke");
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: "write_file", path: TEST_PATH });
    expect(events[0]?.code).toContain("class X");
    expect(events[0]?.code).not.toContain(secret);
    expect(events[0]?.code).toContain("[REDACTED]");
    const stream = readFileSync(join(root, `attempt-${attempt}`, "tirion-stream.jsonl"), "utf8");
    expect(stream).not.toContain(secret);
  });
});

describe("writeTest: rejections", () => {
  it.each([
    ["a production file", "src/main/java/Calc.java"],
    ["pom.xml", "pom.xml"],
    ["a new file elsewhere", "src/test/java/org/example/Other.java"],
    ["an ignored-style hidden file", ".tirion/state.json"],
  ])("rejects %s changed besides the test", async (_label, extra) => {
    const f = fake((spec) => {
      createTest(spec);
      const file = join(spec.cwd, ...extra.split("/"));
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "changed\n");
    });
    const input = inputFor(f.runner);
    const result = await writeTest(input);
    expect(result).toMatchObject({ ok: false, kind: "forbidden_change" });
    if (result.ok) return;
    expect(result.reason).toContain(extra);
    expect(result.cost?.costUsd).toBe(0.123456);
    expect(existsSync(join(input.attemptDir, "checkout"))).toBe(false);
  });

  it("rejects a deleted tracked file and changes to .git configuration", async () => {
    const deleting = fake((spec) => {
      createTest(spec);
      writeFileSync(join(spec.cwd, "pom.xml"), "");
    });
    expect(await writeTest(inputFor(deleting.runner))).toMatchObject({ ok: false, kind: "forbidden_change" });
    const config = fake((spec) => {
      createTest(spec);
      // A worktree shares the repository's config and hooks with the target repository.
      writeFileSync(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}\n[alias]\n\tx = !echo\n`);
    });
    const result = await writeTest(inputFor(config.runner));
    expect(result).toMatchObject({ ok: false, kind: "forbidden_change" });
    const hook = fake((spec) => {
      createTest(spec);
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
    });
    expect(await writeTest(inputFor(hook.runner))).toMatchObject({ ok: false, kind: "forbidden_change" });
  });

  it("rejects an exit code of 0 without any work", async () => {
    const result = await writeTest(inputFor(fake(() => undefined).runner));
    expect(result).toMatchObject({ ok: false, kind: "no_change" });
  });

  it("rejects an empty file", async () => {
    const result = await writeTest(inputFor(fake((spec) => createTest(spec, "")).runner));
    expect(result).toMatchObject({ ok: false, kind: "invalid_output" });
  });

  it("rejects a file that is not UTF-8", async () => {
    const f = fake((spec) => {
      const file = join(spec.cwd, ...TEST_PATH.split("/"));
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, Buffer.from([0xff, 0xfe, 0x41]));
    });
    expect(await writeTest(inputFor(f.runner))).toMatchObject({ ok: false, kind: "invalid_output" });
  });

  it("rejects success without a usable result file", async () => {
    const f = fake((spec) => createTest(spec), { result: null });
    expect(await writeTest(inputFor(f.runner))).toMatchObject({ ok: false, kind: "invalid_output" });
    const noSession = fake((spec) => createTest(spec), { result: { outcome: { status: "completed" } } });
    expect(await writeTest(inputFor(noSession.runner))).toMatchObject({ ok: false, kind: "invalid_output" });
  });

  it("rejects a run that did not complete, a non-zero exit and a timeout, keeping the cost", async () => {
    const incomplete = fake((spec) => createTest(spec), { result: { ...RESULT, outcome: { status: "failed" } } });
    expect(await writeTest(inputFor(incomplete.runner))).toMatchObject({ ok: false, kind: "tirion_failed" });
    const crashed = fake((spec) => createTest(spec), { exitCode: 2, stderr: "boom" });
    const crash = await writeTest(inputFor(crashed.runner));
    expect(crash).toMatchObject({ ok: false, kind: "tirion_failed" });
    if (!crash.ok) expect(crash.cost?.sessionId).toBe("sess_abc");
    const slow = fake(() => undefined, { exitCode: null, timedOut: true });
    const timeout = await writeTest(inputFor(slow.runner));
    expect(timeout).toMatchObject({ ok: false, kind: "timeout" });
    if (!timeout.ok) expect(timeout.cost?.outcome).toBe("timeout");
  });

  it("reports a process that cannot start", async () => {
    const runner: TirionRunner = async () => ({ exitCode: null, timedOut: false, stderr: "", spawnError: "ENOENT" });
    const result = await writeTest(inputFor(runner));
    expect(result).toMatchObject({ ok: false, kind: "tirion_failed", cost: null });
  });

  it("keeps an unknown cost as null with source unknown", async () => {
    const noCost = { session_id: "sess_x", outcome: { status: "completed" }, usage: { session: {} } };
    const result = await writeTest(inputFor(fake((spec) => createTest(spec), { result: noCost }).runner));
    if (!result.ok) throw new Error(result.reason);
    expect(result.cost).toMatchObject({ costUsd: null, costSource: "unknown", configuredModel: "unknown" });
  });

  it("rejects bad input before touching anything", async () => {
    const runner = fake(() => undefined).runner;
    expect(await writeTest(inputFor(runner, { baseCommit: "main" }))).toMatchObject({ ok: false, kind: "invalid_input" });
    expect(await writeTest(inputFor(runner, { round: 4 }))).toMatchObject({ ok: false, kind: "invalid_input" });
    expect(await writeTest(inputFor(runner, { attemptDir: "relative/dir" }))).toMatchObject({ ok: false, kind: "invalid_input" });
    expect(await writeTest(inputFor(runner, { brief: { ...BRIEF, decision: "defer", deferReason: "x" } }))).toMatchObject({ ok: false, kind: "invalid_input" });
    expect(await writeTest(inputFor(runner, { brief: { ...BRIEF, clusterId: "other" } }))).toMatchObject({ ok: false, kind: "invalid_input" });
  });

  it("fails closed when the base commit does not exist or the settings lack a table", async () => {
    const runner = fake(() => undefined);
    const missing = await writeTest(inputFor(runner.runner, { baseCommit: "1".repeat(40) }));
    expect(missing).toMatchObject({ ok: false, kind: "checkout_failed" });
    writeFileSync(join(root, "user-settings.toml"), "[roles]\nbuild = \"x\"\n");
    const noSections = await writeTest(inputFor(runner.runner));
    expect(noSections).toMatchObject({ ok: false, kind: "settings_failed" });
    expect(runner.specs).toHaveLength(0);
  });

  it("refuses when the test file already exists at the base commit", async () => {
    mkdirSync(join(repo, ...TEST_PATH.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(repo, ...TEST_PATH.split("/")), "class Old {}\n");
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "with test"]);
    const withTest = git(repo, ["rev-parse", "HEAD"]);
    const result = await writeTest(inputFor(fake(() => undefined).runner, { baseCommit: withTest }));
    expect(result).toMatchObject({ ok: false, kind: "checkout_failed" });
  });
});

describe("pure helpers", () => {
  it("derives the one permitted path and class name", () => {
    expect(testPathFor("org.apache.commons.validator.routines.ISBNValidator")).toBe("src/test/java/org/apache/commons/validator/routines/ISBNValidatorGraveyardTest.java");
    expect(testPathFor("org.example.Outer$Inner")).toBe("src/test/java/org/example/OuterGraveyardTest.java");
    expect(testClassNameFor("a.b.C")).toBe("CGraveyardTest");
    expect(testPathFor("Top")).toBe("src/test/java/TopGraveyardTest.java");
    for (const bad of ["../x", "a/b.C", "a.b.C;rm", "a..b", ""]) {
      expect(() => testPathFor(bad)).toThrow();
    }
  });

  it("copies only the provider, model and role tables and the schema version", () => {
    const out = extractSettingsSections(USER_SETTINGS);
    expect(out.startsWith("schema_version = 3")).toBe(true);
    expect(out).toContain("[provider_profiles.anthropic]");
    expect(out).not.toContain("[tui]");
    expect(out).not.toContain("access");
    expect(() => extractSettingsSections("[roles]\nbuild = \"x\"\n")).toThrow(SettingsError);
  });

  it("writes Read deny rules only for paths that make a plain rule", () => {
    const toml = permissionsToml(TEST_PATH, ["C:\\Users\\a b\\AppData\\Tirion\\config\\", "/x/file.toml", "/weird/(dir)/", "/glob/*/", "/q\"uote", "/", ""]);
    expect(toml).toContain('"Read(C:/Users/a b/AppData/Tirion/config/**)"');
    expect(toml).toContain('"Read(/x/file.toml)"');
    expect(toml).not.toMatch(/weird|glob|uote/);
    expect(toml).not.toContain('"Read(/**)"');
    expect(readDenyRules()).toEqual(SENSITIVE_READS.map((p) => `Read(${p})`));
  });

  it("refuses a test path that is not plain", () => {
    expect(() => buildSettingsToml(USER_SETTINGS, "src/test/../../pom.xml")).toThrow(SettingsError);
    expect(() => buildSettingsToml(USER_SETTINGS, 'a"b.java')).toThrow(SettingsError);
    expect(buildSettingsToml(USER_SETTINGS, TEST_PATH)).toContain(`Edit(${TEST_PATH})`);
  });

  it("limits feedback and names the file in the prompt", () => {
    const feedback = Array.from({ length: 20 }, (_, i) => `reason ${i} ${"x".repeat(3000)}`);
    const prompt = buildPrompt({ cluster: CLUSTER, brief: BRIEF, testPath: TEST_PATH, testClassName: TEST_CLASS, previousContent: "x", feedback, round: 3 });
    expect(prompt).toContain("reason 19");
    expect(prompt).not.toContain("reason 3 ");
    expect(prompt.length).toBeLessThan(20_000);
    expect(prompt).toContain("Keep every existing test exactly as it is");
  });

  it("keeps the reasons of every earlier round, labelled and in order", () => {
    const feedback = [...roundFeedback(1, "policy", ["locale: String.format needs an explicit Locale (line 36)"]), ...roundFeedback(2, "suite", ["MethodName: IBAN_CHECK_DIGIT"])];
    const prompt = buildPrompt({ cluster: CLUSTER, brief: BRIEF, testPath: TEST_PATH, testClassName: TEST_CLASS, previousContent: "x", feedback, round: 3 });
    const one = prompt.indexOf("Round 1 (policy): locale: String.format needs an explicit Locale (line 36)");
    expect(one).toBeGreaterThan(-1);
    expect(prompt.indexOf("Round 2 (suite): MethodName: IBAN_CHECK_DIGIT")).toBeGreaterThan(one);
    expect(roundFeedback(1, "suite", ["a", "b", "c", "d", "e", "f"])).toHaveLength(4);
  });

  it("finds Tirion and the settings file without PATH", () => {
    const exists = (p: string): boolean => p.endsWith("tirion.exe");
    expect(tirionExecutable({ env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, platform: "win32", exists, home: "C:\\Users\\u" })).toMatch(/Programs[\\/]tirion[\\/]tirion\.exe$/);
    expect(() => tirionExecutable({ env: {}, platform: "linux", exists: () => false, home: "/h" })).toThrow(/GRAVEYARD_TIRION/);
    expect(() => tirionExecutable({ env: { GRAVEYARD_TIRION: "tirion" }, platform: "linux", exists: () => true })).toThrow();
    expect(userSettingsPath({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32" })).toMatch(/Tirion[\\/]config[\\/]user-settings\.toml$/);
    expect(userSettingsPath({ env: { TIRION_HOME: "/t" }, platform: "linux", home: "/h" })).toMatch(/[\\/]t[\\/]config[\\/]user-settings\.toml$/);
    // Linux default: ~/.tirion/config; XDG_CONFIG_HOME is not consulted.
    expect(userSettingsPath({ env: {}, platform: "linux", home: "/h" })).toBe(join("/h", ".tirion", "config", "user-settings.toml"));
    expect(userSettingsPath({ env: { XDG_CONFIG_HOME: "/x" }, platform: "linux", home: "/h" })).toBe(join("/h", ".tirion", "config", "user-settings.toml"));
  });

  it("extracts events from nested stream lines only for allowed tools", () => {
    expect(sanitizeToolEvent(JSON.stringify({ item: { tool: "grep", input: { path: "src" } } }))).toEqual({ tool: "grep", path: "src", code: null });
    expect(sanitizeToolEvent(JSON.stringify({ tool: "Bash", arguments: { command: "ls" } }))).toBeNull();
    expect(sanitizeToolEvent("{")).toBeNull();
  });
});
