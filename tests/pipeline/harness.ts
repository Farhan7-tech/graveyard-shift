import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { createDurableProvider, type ProviderHooks } from "../../src/agents/durable-provider.js";
import type { CostRecord } from "../../src/contracts.js";
import { readJsonl, type LogRecord } from "../../src/log/jsonl.js";
import { buildCorpus, createGitReader } from "../../src/sources/corpus.js";
import { mutationKey } from "../../src/pit/identity.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { listTestMethods } from "../../src/verify/candidate-policy.js";
import type { PhaseCompleted, PhaseName, PhaseResult, RunPhaseInput } from "../../src/verify/docker.js";
import { sha256Of } from "../../src/certificate/certificate.js";
import type { CrewOptions, CrewRun, ProviderEnv } from "../../src/pipeline/crew.js";
import { runCrew } from "../../src/pipeline/crew.js";
import type { FixedInputs } from "../../src/pipeline/config.js";
import type { TirionRunner, TirionRunSpec } from "../../src/writer/tirion-writer.js";
import { git, makeRepo } from "../helpers/fixture.js";
import { MUTATORS, mutationXml, reportXml } from "../pit/fixtures.js";
import { FIRST_METHOD, javaSource, SECOND_METHOD, TEST_CLASS_FQN, TEST_PATH } from "../verify/fixtures.js";

export const CLASS_NAME = "org.apache.commons.validator.routines.ISBNValidator";
export const PRODUCTION = "src/main/java/org/apache/commons/validator/routines/ISBNValidator.java";
export const QUOTE = "returning true only when the check digit is correct";
export const BASELINE_TESTS = 100;
const DESCRIPTOR = "(Ljava/lang/String;)Z";

const PRODUCTION_SOURCE = [
  "package org.apache.commons.validator.routines;",
  "",
  "/**",
  " * Validates ISBN codes.",
  " */",
  "public class ISBNValidator {",
  "    private static final ISBNValidator INSTANCE = new ISBNValidator();",
  "",
  "    public static ISBNValidator getInstance() {",
  "        return INSTANCE;",
  "    }",
  "",
  "    /**",
  "     * Validate an ISBN code, returning true only when the check digit is correct.",
  "     */",
  "    public boolean isValid(final String code) {",
  "        if (code == null) {",
  "            return false;",
  "        }",
  "        return code.length() == 10;",
  "    }",
  "",
  "    /**",
  "     * Returns the code converted to ISBN-13, or null when it is invalid.",
  "     */",
  "    public boolean validate(final String code) {",
  "        if (code == null || code.isEmpty()) {",
  "            return false;",
  "        }",
  "        return code.length() >= 10;",
  "    }",
  "}",
  "",
].join("\n");

function lineOf(needle: string): number {
  return PRODUCTION_SOURCE.split("\n").findIndex((l) => l.includes(needle)) + 1;
}

interface Spec {
  readonly index: number;
  readonly method: string;
  readonly status: "SURVIVED" | "NO_COVERAGE" | "KILLED";
  readonly line: number;
}

export const SPECS: readonly Spec[] = [
  { index: 5, method: "isValid", status: "SURVIVED", line: lineOf("return code.length() == 10") },
  { index: 1, method: "validate", status: "SURVIVED", line: lineOf("code.isEmpty()") },
  { index: 3, method: "validate", status: "SURVIVED", line: lineOf("code.length() >= 10") },
  { index: 2, method: "validate", status: "NO_COVERAGE", line: lineOf("code == null || code.isEmpty()") },
  { index: 4, method: "validate", status: "KILLED", line: lineOf("return false;") },
];

const OLD_KILLER = "org.apache.commons.validator.routines.ISBNValidatorTest.old()";
const DEFAULT_KILLER = `${TEST_CLASS_FQN}.firstCase()`;

function xmlOf(kills: readonly number[], newKiller: string = DEFAULT_KILLER): string {
  return reportXml(
    SPECS.map((s) => {
      const killedNow = kills.includes(s.index);
      const status = killedNow ? "KILLED" : s.status;
      let killer = "";
      if (killedNow) killer = newKiller;
      else if (s.status === "KILLED") killer = OLD_KILLER;
      return mutationXml({
        status,
        detected: status === "KILLED" ? "true" : "false",
        mutatedClass: CLASS_NAME,
        mutatedMethod: s.method,
        methodDescription: DESCRIPTOR,
        lineNumber: String(s.line),
        indexes: [String(s.index)],
        mutator: MUTATORS.BOUNDARY,
        killingTests: killer,
      });
    }),
    " partial='true'",
  );
}

export function baselineXml(): string {
  return xmlOf([]);
}

export function keyOfIndex(index: number): string {
  const found = SPECS.find((s) => s.index === index);
  if (found === undefined) throw new Error(`no mutation ${index}`);
  return keyFor(found);
}

function keyFor(s: Spec): string {
  return mutationKey({ mutatedClass: CLASS_NAME, mutatedMethod: s.method, methodDescription: DESCRIPTOR, indexes: [s.index], mutator: MUTATORS.BOUNDARY });
}

// ---------------------------------------------------------------------------------------------
// Fake container phases
// ---------------------------------------------------------------------------------------------

function surefireXml(suite: string, names: readonly string[]): string {
  const cases = names.map((n) => `<testcase name="${n}" classname="${suite}" time="0.01"/>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${suite}" time="0.1" tests="${names.length}" errors="0" skipped="0" failures="0">\n${cases}\n</testsuite>`;
}

function phaseOf(phase: PhaseName, steps: ReadonlyArray<[string, number]>, files: Record<string, string>): PhaseCompleted {
  return {
    kind: "completed",
    phase,
    containerName: `gs-verify-${phase}-test`,
    durationMs: 12,
    steps: steps.map(([name, exitCode]) => ({ name, exitCode, durationMs: 5 })),
    files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text, "utf8"), sha256: sha256Of(text) })),
    stderrTail: "",
  };
}

// ---------------------------------------------------------------------------------------------
// Test contents
// ---------------------------------------------------------------------------------------------

const THIRD_METHOD = ["    @Test", "    void thirdCase() {", '        assertTrue(ISBNValidator.getInstance().isValid("0306406152"));', "    }"].join("\n");

export const CONTENT_A = javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}` });
export const CONTENT_B = javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}\n\n${THIRD_METHOD}` });

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

export interface Calls {
  triager: number;
  auditor: number;
  writer: number;
  phases: Record<string, number>;
  prompts: string[];
}

export interface HarnessConfig {
  /** Indexes the new test kills, per verification (PIT phase call), in order. The last entry repeats. */
  kills: number[][];
  /** Test file content per Writer call; the last repeats. */
  contents: string[];
  triage: "write" | "defer" | "garbage";
  audit: "SUPPORTED" | "UNSUPPORTED" | "CONTRADICTS" | "UNCERTAIN";
  /** When set, phases of this name return an infrastructure failure while the flag is true. */
  infrastructure: { phase: PhaseName | null; on: boolean };
  writerModel: string;
  auditorModel: string;
  /** Throw from the live view right after this event, once (simulates a crash right after it was logged). */
  crashAfterEvent: { event: string; agent?: string } | null;
}

export class Crash extends Error {
  override readonly name = "Crash";
}

export interface Harness {
  readonly root: string;
  readonly stateDir: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly cfg: HarnessConfig;
  readonly calls: Calls;
  readonly printed: string[];
  run(extra?: Partial<CrewOptions>): Promise<CrewRun>;
  events(): LogRecord[];
  options(extra?: Partial<CrewOptions>): CrewOptions;
}

const USER_SETTINGS = [
  "schema_version = 3",
  "",
  "[provider_profiles]",
  "",
  "[provider_profiles.anthropic]",
  'service = "anthropic"',
  "",
  "[model_profiles.writer]",
  'base_model = "writer-model"',
  'provider_profile = "anthropic"',
  "",
  "[roles]",
  'build = "writer"',
  "",
].join("\n");

function userText(request: ModelRequest): string {
  const user = [...request.messages].reverse().find((m) => m.role === "user");
  const content = user?.content;
  return typeof content === "string" ? content : "";
}

function triageAnswer(prompt: string, mode: HarnessConfig["triage"]): string {
  if (mode === "garbage") return "not json at all";
  const cluster = /Cluster (\S+):/.exec(prompt)?.[1] ?? "?";
  const keys = [...prompt.matchAll(/^- (M\d+): /gm)].map((m) => m[1] ?? "");
  const write = mode === "write";
  return JSON.stringify({
    clusterId: cluster,
    decision: write ? "write" : "defer",
    deferReason: write ? null : "no documented contract for this behavior",
    behaviorAtRisk: "A code with a wrong check digit must be rejected.",
    contract: [{ sourceId: "javadoc-ISBNValidator", quote: QUOTE, location: "isValid Javadoc" }],
    mutationAssessments: keys.map((key) => ({ key, assessment: "distinguishable", reason: "the contract defines the result" })),
    suggestedCases: write ? [{ input: "0306406152", expected: "true", rationale: "a valid code" }] : [],
  });
}

function auditAnswer(prompt: string, disposition: HarnessConfig["audit"]): string {
  const ids = [...prompt.matchAll(/- id (A\d+), line/g)].map((m) => m[1] ?? "");
  return JSON.stringify({
    assertions: ids.map((assertionId) => ({
      assertionId,
      expected: "the documented result",
      quotes: [{ sourceId: "javadoc-ISBNValidator", quote: QUOTE, location: "isValid Javadoc" }],
      explanation: "The Javadoc states this result.",
      unsourcedFacts: [],
      disposition,
    })),
  });
}

export function makeHarness(root: string, over: Partial<HarnessConfig> = {}): Harness {
  const repo = join(root, "target");
  makeRepo(repo);
  mkdirSync(join(repo, "src", "main", "java", "org", "apache", "commons", "validator", "routines"), { recursive: true });
  mkdirSync(join(repo, "src", "test", "java", "org", "apache", "commons", "validator", "routines"), { recursive: true });
  writeFileSync(join(repo, "pom.xml"), "<project/>\n");
  writeFileSync(join(repo, PRODUCTION), PRODUCTION_SOURCE);
  writeFileSync(join(repo, "src/test/java/org/apache/commons/validator/routines/ISBNValidatorTest.java"), "package org.apache.commons.validator.routines;\n\nclass ISBNValidatorTest {}\n");
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base"]);
  const baseCommit = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(root, "baseline.xml"), baselineXml());
  writeFileSync(join(root, "user-settings.toml"), USER_SETTINGS);

  const cfg: HarnessConfig = {
    kills: [[5, 1]],
    contents: [CONTENT_A],
    triage: "write",
    audit: "SUPPORTED",
    infrastructure: { phase: null, on: false },
    writerModel: "writer-model",
    auditorModel: "auditor-x",
    crashAfterEvent: null,
    ...over,
  };
  const calls: Calls = { triager: 0, auditor: 0, writer: 0, phases: {}, prompts: [] };
  const printed: string[] = [];
  let currentContent = CONTENT_A;
  const stateDir = join(root, "state");

  const fixed: FixedInputs = {
    targetConfig: { name: "target.json", sha256: "a".repeat(64) },
    target: parseTargetConfig({
      repository: "https://github.com/example/validator",
      upstream: "https://github.com/apache/validator",
      baseCommit,
      pitVersion: "1.31.0",
      pitJunit5PluginVersion: "1.2.3",
      commonsTextVersion: "1.14.0",
      commonsLang3Version: "3.18.0",
      threads: 2,
      fullMutationMatrix: true,
      mutators: "DEFAULTS",
      targetTests: "org.apache.commons.validator.routines.*",
      targetClasses: ["org.apache.commons.validator.routines.ISBNValidator"],
    }),
    sources: { version: 1, userAgent: "test", sources: [] },
    lock: { version: 1, sources: [] },
    verifier: {
      imageId: `sha256:${"b".repeat(64)}`,
      baseImageDigest: `sha256:${"e".repeat(64)}`,
      jdk: "21.0.7",
      maven: "3.9.10",
      pit: "1.31.0",
      junitPlugin: "1.2.3",
      mutators: "DEFAULTS",
      dockerfile: "FROM scratch\n",
      jobScript: "#!/bin/sh\necho job\n",
    },
  };

  const phaseFor = (input: RunPhaseInput): PhaseResult => {
    calls.phases[input.phase] = (calls.phases[input.phase] ?? 0) + 1;
    if (cfg.infrastructure.on && cfg.infrastructure.phase === input.phase) {
      return { kind: "infrastructure", phase: input.phase, reason: "docker-error", message: "docker daemon is not running", containerName: "c", durationMs: 1, stderrTail: "" };
    }
    const methods = (listTestMethods(currentContent) ?? []).map((m) => `${m.name}()`);
    if (input.phase === "baseline") {
      return phaseOf("baseline", [["compile", 0], ["pit", 0]], { "logs/pit.log": "ok\n", "pit/mutations.xml": baselineXml() });
    }
    if (input.phase === "original") {
      const xml = surefireXml(TEST_CLASS_FQN, methods);
      const files: Record<string, string> = { "logs/compile.log": "[INFO] compiled\n" };
      const steps: Array<[string, number]> = [["compile", 0]];
      for (const i of [1, 2, 3]) {
        steps.push([`surefire-${i}`, 0]);
        files[`original-${i}/TEST-${TEST_CLASS_FQN}.xml`] = xml;
      }
      // The job also runs every method the verifier names on its own.
      (input.args[1] ?? "").split(",").filter((m) => m !== "").forEach((method, i) => {
        steps.push([`single-${i + 1}`, 0]);
        files[`single-${i + 1}/TEST-${TEST_CLASS_FQN}.xml`] = surefireXml(TEST_CLASS_FQN, [`${method}()`]);
      });
      return phaseOf("original", steps, files);
    }
    if (input.phase === "suite") {
      const other = surefireXml("a.OtherTest", Array.from({ length: BASELINE_TESTS }, (_, i) => `t${i}()`));
      return phaseOf("suite", [["verify", 0]], {
        "logs/verify.log": "[INFO] BUILD SUCCESS\n",
        "suite/TEST-a.OtherTest.xml": other,
        [`suite/TEST-${TEST_CLASS_FQN}.xml`]: surefireXml(TEST_CLASS_FQN, methods),
      });
    }
    const n = (calls.phases["pit"] ?? 1) - 1;
    const kills = cfg.kills[Math.min(n, cfg.kills.length - 1)] ?? [];
    // The kill is credited to the newest method of the file, which is always one added in this round.
    const newest = methods.at(-1) ?? "firstCase()";
    return phaseOf("pit", [["compile", 0], ["pit", 0]], { "logs/pit.log": "ok\n", "pit/mutations.xml": xmlOf(kills, `${TEST_CLASS_FQN}.${newest}`) });
  };
  const runPhase = (input: RunPhaseInput): Promise<PhaseResult> => Promise.resolve(phaseFor(input));

  const tirionRunner: TirionRunner = async (spec: TirionRunSpec) => {
    calls.writer += 1;
    const content = cfg.contents[Math.min(calls.writer - 1, cfg.contents.length - 1)] ?? CONTENT_A;
    currentContent = content;
    const promptArg = spec.args[spec.args.indexOf("--prompt") + 1] ?? "";
    calls.prompts.push(readFileSync(promptArg.replace(/^@/, ""), "utf8"));
    const file = join(spec.cwd, ...TEST_PATH.split("/"));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    spec.onStdoutLine(JSON.stringify({ tool: "write_file", arguments: { path: TEST_PATH, content: "// code" } }));
    const result = {
      session_id: `sess_${calls.writer}`,
      configured_model: cfg.writerModel,
      outcome: { status: "completed" },
      usage: { session: { estimated_usd_micros: 120_000, provider_requests: [{ served_model: cfg.writerModel }] } },
    };
    writeFileSync(spec.args[spec.args.indexOf("--result-file") + 1] ?? "", JSON.stringify(result));
    return { exitCode: 0, timedOut: false, stderr: "", spawnError: null };
  };

  const fakeAnswer = (agent: "triager" | "auditor", itemId: string, model: string, hooks: ProviderHooks, callNumber: number, request: ModelRequest): ModelResponse => {
    const callId = `fake-${agent}-${itemId}-${calls[agent]}-${callNumber}`;
    hooks.reserve(callId, 0.5);
    const startedAt = new Date().toISOString();
    const record: CostRecord = {
      callId,
      agent,
      item: itemId,
      provider: "claude-cli",
      configuredModel: model,
      servedModels: [model],
      sessionId: null,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: 0.1,
      costSource: "provider_reported",
      startedAt,
      finishedAt: startedAt,
      outcome: "ok",
    };
    try {
      const prompt = userText(request);
      const content = agent === "triager" ? triageAnswer(prompt, cfg.triage) : auditAnswer(prompt, cfg.audit);
      return { content, metadata: { servedModels: [model] } };
    } finally {
      hooks.onCost(record);
    }
  };

  const fakeInner = (agent: "triager" | "auditor", itemId: string, model: string, hooks: ProviderHooks): ModelProvider => {
    let n = 0;
    return {
      id: model,
      supports: ["text"],
      billing: "free",
      generate: (request: ModelRequest): Promise<ModelResponse> => {
        calls[agent] += 1;
        n += 1;
        try {
          return Promise.resolve(fakeAnswer(agent, itemId, model, hooks, n, request));
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
  };

  const providers = (itemId: string, env: ProviderEnv): { triager: ModelProvider; auditor: ModelProvider } => {
    const make = (agent: "triager" | "auditor", model: string): ModelProvider =>
      createDurableProvider({
        createInner: (hooks) => fakeInner(agent, itemId, model, hooks),
        store: env.store,
        costs: env.costs,
        log: env.log,
        item: itemId,
      });
    return { triager: make("triager", "triager-x"), auditor: make("auditor", cfg.auditorModel) };
  };

  let armed = true;
  const options = (extra: Partial<CrewOptions> = {}): CrewOptions => ({
    campaign: "camp1",
    stateDir,
    workRoot: root,
    targetRepo: repo,
    baseline: "baseline.xml",
    limitUsd: 1000,
    // A simulated crash is a dead process: nothing retries it in the same run. The reserve has its own tests.
    retryFailed: false,
    finishReserveUsd: 0,
    baselineTests: BASELINE_TESTS,
    fixed,
    runPhase,
    tirionRunner,
    providers,
    corpus: (className) =>
      buildCorpus({
        className,
        baseCommit,
        git: createGitReader(repo, baseCommit),
        workRoot: root,
        config: fixed.sources,
        lock: fixed.lock,
      }).then((c) => c.docs),
    userSettingsPath: join(root, "user-settings.toml"),
    tirionPath: String.raw`C:\fake\tirion.exe`,
    env: { ...process.env, TRIAGER_MODEL: "triager-x", AUDITOR_MODEL: cfg.auditorModel },
    isProcessAlive: () => false,
    sleep: async () => undefined,
    out: (line) => {
      printed.push(line);
      const crash = cfg.crashAfterEvent;
      if (crash !== null && armed && line.includes(crash.event) && (crash.agent === undefined || line.includes(crash.agent))) {
        armed = false;
        throw new Crash(`simulated crash after ${crash.event}`);
      }
    },
    ...extra,
  });
  return {
    root,
    stateDir,
    repo,
    baseCommit,
    cfg,
    calls,
    printed,
    options,
    run: (extra) => runCrew(options(extra)),
    events: () => readJsonl(join(stateDir, "run.jsonl")).records,
  };
}
