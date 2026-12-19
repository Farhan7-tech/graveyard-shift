import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Candidate, Cluster, MutationRef } from "../../src/contracts.js";
import { mutationKey } from "../../src/pit/identity.js";
import { parseMutationsXml, type PitMutation } from "../../src/pit/parse.js";
import {
  directoryTreeHash,
  changedFiles,
  caseBelongsTo,
  createGitSource,
  DEFAULT_TIMEOUTS,
  evaluatePit,
  isNewMethodKill,
  isNewTestName,
  parseSurefireReport,
  SINGLE_RUN_ALLOWANCE_MS,
  singleRunMethods,
  verifyCandidate,
  type InfrastructureResult,
  type VerdictResult,
  type VerifierDeps,
  type VerifyInput,
  type VerifyResult,
} from "../../src/verify/verifier.js";
import {
  readTar,
  SOURCE_TAR_LIMITS,
  writeTar,
  type PhaseCompleted,
  type PhaseName,
  type PhaseResult,
  type RunPhaseInput,
  type TarInputEntry,
} from "../../src/verify/docker.js";
import { CANONICAL_LICENSE_HEADER } from "../../src/verify/candidate-policy.js";
import { addCommit, git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";
import { MUTATORS, mutationXml, reportXml } from "../pit/fixtures.js";
import {
  BASE_COMMIT,
  candidateOf,
  CLASS_NAME,
  FIRST_METHOD,
  javaSource,
  methodWith,
  SECOND_METHOD,
  TEST_CLASS_FQN,
  TEST_CLASS_NAME,
  TEST_PATH,
} from "./fixtures.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function entry(path: string, text: string, mode = 0o644): TarInputEntry {
  return { path, type: "file", mode, data: Buffer.from(text, "utf8") };
}

const PRODUCTION = "src/main/java/org/apache/commons/validator/routines/ISBNValidator.java";

function baseEntries(): TarInputEntry[] {
  return [
    entry("pom.xml", "<project/>\n"),
    entry(".mvn/jvm.config", "-Xmx1g\n"),
    entry(PRODUCTION, "package org.apache.commons.validator.routines;\npublic class ISBNValidator {}\n"),
    entry("src/main/java/org/apache/commons/validator/routines/Other.java", "class Other {}\n"),
    entry("src/main/resources/messages.properties", "a=b\n"),
    entry("src/test/java/org/apache/commons/validator/routines/ISBNValidatorTest.java", `${CANONICAL_LICENSE_HEADER}\npackage x;\n`),
  ];
}

const BASE_TAR = writeTar(baseEntries());
const BASE_TREE = await directoryTreeHash(readTar(BASE_TAR, SOURCE_TAR_LIMITS));

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function surefireXml(
  suite: string,
  cases: ReadonlyArray<{ name: string; outcome?: "pass" | "fail" | "error" | "skip"; message?: string }>,
): string {
  const count = (o: string): number => cases.filter((c) => (c.outcome ?? "pass") === o).length;
  const body = cases
    .map((c) => {
      const open = `<testcase name="${c.name}" classname="${suite}" time="0.01"`;
      switch (c.outcome ?? "pass") {
        case "fail":
          return `${open}><failure message="${c.message ?? "expected: &lt;1&gt; but was: &lt;2&gt;"}" type="org.opentest4j.AssertionFailedError">stack</failure></testcase>`;
        case "error":
          return `${open}><error message="${c.message ?? "boom"}" type="java.lang.IllegalStateException">stack</error></testcase>`;
        case "skip":
          return `${open}><skipped message="skipped"/></testcase>`;
        default:
          return `${open}/>`;
      }
    })
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${suite}" time="0.1" tests="${cases.length}" errors="${count("error")}" skipped="${count("skip")}" failures="${count("fail")}">`,
    '<properties><property name="java.version" value="21"/></properties>',
    body,
    "<system-out><![CDATA[some <output> & more]]></system-out>",
    "</testsuite>",
  ].join("\n");
}

function phaseOf(
  phase: PhaseName,
  steps: ReadonlyArray<[string, number]>,
  files: Record<string, string> = {},
): PhaseCompleted {
  const data = Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text, "utf8"), sha256: sha256(text) }));
  return {
    kind: "completed",
    phase,
    containerName: `gs-verify-${phase}-test`,
    durationMs: 10,
    steps: steps.map(([name, exitCode]) => ({ name, exitCode, durationMs: 100 })),
    files: data,
    stderrTail: "",
  };
}

const TWO_TESTS = [{ name: "firstCase()" }, { name: "secondCase()" }];

interface OriginalOptions {
  runs?: Array<string | null>;
  compile?: number;
  exits?: number[];
  /** The report of each single-method run (default: one clean case named after the method). */
  singles?: Array<string | null>;
  singleExits?: number[];
  /** Methods run on their own, in order (default: the two new methods of the default candidate). */
  singleMethods?: string[];
}

const DEFAULT_SINGLE_METHODS = ["firstCase", "secondCase"];

/** The `single-N` steps and files the job writes when the three normal runs are clean. */
function singleRuns(options: OriginalOptions, steps: Array<[string, number]>, files: Record<string, string>): void {
  const methods = options.singleMethods ?? DEFAULT_SINGLE_METHODS;
  methods.forEach((method, i) => {
    steps.push([`single-${i + 1}`, options.singleExits?.[i] ?? 0]);
    const text = options.singles === undefined ? surefireXml(TEST_CLASS_FQN, [{ name: `${method}()` }]) : options.singles[i];
    if (text !== null && text !== undefined) {
      files[`single-${i + 1}/TEST-${TEST_CLASS_FQN}.xml`] = text;
    }
  });
}

function originalPhase(options: OriginalOptions = {}): PhaseCompleted {
  const xml = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
  const runs = options.runs ?? [xml, xml, xml];
  const files: Record<string, string> = { "logs/compile.log": "[INFO] compiled\n", "logs/surefire-1.log": "[INFO] ok\n" };
  const steps: Array<[string, number]> = [["compile", options.compile ?? 0]];
  if ((options.compile ?? 0) === 0) {
    runs.forEach((text, i) => {
      steps.push([`surefire-${i + 1}`, options.exits?.[i] ?? 0]);
      if (text !== null) {
        files[`original-${i + 1}/TEST-${TEST_CLASS_FQN}.xml`] = text;
      }
    });
    if (!(options.exits ?? []).some((code) => code !== 0)) {
      singleRuns(options, steps, files);
    }
  } else {
    files["logs/compile.log"] = "[ERROR] ISBNValidatorGraveyardTest.java:[12,5] cannot find symbol\n";
  }
  return phaseOf("original", steps, files);
}

const BASELINE_TESTS = 100;

function suitePhase(options: { total?: number; exit?: number; mine?: string; failures?: number } = {}): PhaseCompleted {
  const other = surefireXml("a.OtherTest", [
    ...Array.from({ length: (options.total ?? BASELINE_TESTS + 2) - 2 - (options.failures ?? 0) }, (_, i) => ({ name: `t${i}()` })),
    ...Array.from({ length: options.failures ?? 0 }, (_, i) => ({ name: `f${i}()`, outcome: "fail" as const })),
  ]);
  return phaseOf("suite", [["verify", options.exit ?? 0]], {
    "logs/verify.log": options.exit ? "[ERROR] checkstyle violation\n" : "[INFO] BUILD SUCCESS\n",
    "suite/TEST-a.OtherTest.xml": other,
    [`suite/TEST-${TEST_CLASS_FQN}.xml`]: options.mine ?? surefireXml(TEST_CLASS_FQN, TWO_TESTS),
  });
}

interface MutationSpec {
  index: number;
  status: string;
  killingTests?: string;
}

const NEW_KILL = `${TEST_CLASS_FQN}.firstCase()`;
const OLD_KILL = "org.apache.commons.validator.routines.ISBNValidatorTest.old()";

function xmlFor(specs: readonly MutationSpec[]): string {
  return reportXml(
    specs.map((s) =>
      mutationXml({
        mutatedClass: CLASS_NAME,
        indexes: [String(s.index)],
        status: s.status,
        detected: s.status === "KILLED" ? "true" : "false",
        killingTests: s.killingTests ?? (s.status === "KILLED" ? OLD_KILL : ""),
        mutator: MUTATORS.BOUNDARY,
        lineNumber: String(10 + s.index),
      }),
    ),
  );
}

const BASELINE_SPECS: MutationSpec[] = [
  { index: 1, status: "SURVIVED" },
  { index: 2, status: "NO_COVERAGE" },
  { index: 3, status: "SURVIVED" },
  { index: 4, status: "KILLED" },
  { index: 5, status: "TIMED_OUT" },
];

const baselineMutations: readonly PitMutation[] = parseMutationsXml(xmlFor(BASELINE_SPECS)).mutations;

function keyOf(index: number): string {
  return mutationKey({
    mutatedClass: CLASS_NAME,
    mutatedMethod: "validate",
    methodDescription: "(Ljava/lang/String;)Z",
    indexes: [index],
    mutator: MUTATORS.BOUNDARY,
  });
}

function refOf(index: number, status: "SURVIVED" | "NO_COVERAGE"): MutationRef {
  return {
    key: keyOf(index),
    displayId: keyOf(index).slice(0, 10),
    className: CLASS_NAME,
    method: "validate",
    descriptor: "(Ljava/lang/String;)Z",
    indexes: [index],
    mutator: MUTATORS.BOUNDARY,
    line: 10 + index,
    description: "changed conditional boundary",
    baselineStatus: status,
  };
}

const CLUSTER: Cluster = {
  id: "cluster-1",
  className: CLASS_NAME,
  method: "validate",
  descriptor: "(Ljava/lang/String;)Z",
  mutations: [refOf(1, "SURVIVED"), refOf(2, "NO_COVERAGE")],
};

const KILLS_CLUSTER: MutationSpec[] = [
  { index: 1, status: "KILLED", killingTests: NEW_KILL },
  { index: 2, status: "SURVIVED" },
  { index: 3, status: "KILLED", killingTests: `${OLD_KILL}|${NEW_KILL}` },
  { index: 4, status: "KILLED" },
  { index: 5, status: "TIMED_OUT" },
];

// ---------------------------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------------------------

interface Scenario {
  candidate?: Candidate;
  original?: PhaseResult;
  suite?: PhaseResult;
  pit?: PhaseResult | string;
  gitTree?: string;
  gitFails?: boolean;
  cluster?: Cluster;
  baselineTests?: number;
}

interface Recorded {
  readonly calls: RunPhaseInput[];
  readonly deps: VerifierDeps;
  readonly input: VerifyInput;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    removeDir(dir);
  }
});

function pitPhase(xml: string): PhaseCompleted {
  return phaseOf("pit", [["compile", 0], ["pit", 0]], { "logs/pit.log": "ok\n", "pit/mutations.xml": xml });
}

function scenario(options: Scenario = {}): Recorded {
  const outDir = makeTempDir("verifier");
  dirs.push(outDir);
  const calls: RunPhaseInput[] = [];
  const pit = options.pit ?? pitPhase(xmlFor(KILLS_CLUSTER));
  const results: Record<string, PhaseResult> = {
    original: options.original ?? originalPhase(),
    suite: options.suite ?? suitePhase(),
    pit: typeof pit === "string" ? pitPhase(pit) : pit,
  };
  const deps: VerifierDeps = {
    git: {
      archive: async () => {
        if (options.gitFails === true) {
          throw new Error("git: not a repository");
        }
        return BASE_TAR;
      },
      tree: async () => options.gitTree ?? BASE_TREE,
    },
    runPhase: async (input) => {
      calls.push(input);
      return results[input.phase] as PhaseResult;
    },
    now: (() => {
      let t = 0;
      return () => (t += 5);
    })(),
  };
  const input: VerifyInput = {
    candidate: options.candidate ?? candidateOf(javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}` })),
    cluster: options.cluster ?? CLUSTER,
    imageId: `sha256:${"b".repeat(64)}`,
    baseline: { mutations: baselineMutations, testCount: options.baselineTests ?? BASELINE_TESTS },
    outDir,
  };
  return { calls, deps, input };
}

function verdictOf(result: VerifyResult): VerdictResult {
  if (result.kind !== "verdict") {
    throw new Error(`expected a verdict, got ${result.kind}: ${result.message}`);
  }
  return result;
}

function infrastructureOf(result: VerifyResult): InfrastructureResult {
  if (result.kind !== "infrastructure") {
    throw new Error("expected an infrastructure result");
  }
  return result;
}

async function run(options: Scenario = {}): Promise<{ result: VerifyResult; recorded: Recorded }> {
  const recorded = scenario(options);
  return { result: await verifyCandidate(recorded.deps, recorded.input), recorded };
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

vi.setConfig({ testTimeout: 60_000 });

describe("verifyCandidate", () => {
  it("passes a candidate that kills a cluster mutation with the new test", async () => {
    const { result, recorded } = await run();
    const { verdict, durations } = verdictOf(result);
    expect(verdict.reasons).toEqual([]);
    expect(verdict).toMatchObject({ passed: true, stage: "complete", imageDigest: `sha256:${"b".repeat(64)}`, productionTreeHash: BASE_TREE });
    expect(verdict.runs.map((r) => [r.index, r.testsRun, r.failures, r.errors, r.skipped])).toEqual([
      [1, 2, 0, 0, 0],
      [2, 2, 0, 0, 0],
      [3, 2, 0, 0, 0],
    ]);
    expect(verdict.suite).toMatchObject({ testsRun: BASELINE_TESTS + 2, failures: 0, errors: 0, exitCode: 0 });
    expect(verdict.suite?.checks).toContain("pmd:check");
    expect(verdict.newlyKilled).toEqual([keyOf(1), keyOf(3)].sort());
    const byKey = new Map(verdict.mutations.map((m) => [m.key, m]));
    expect(byKey.get(keyOf(1))).toMatchObject({ before: "SURVIVED", after: "KILLED", killedByNewTest: true });
    expect(byKey.get(keyOf(2))).toMatchObject({ before: "NO_COVERAGE", after: "SURVIVED", killedByNewTest: false });
    expect(durations.totalMs).toBeGreaterThan(0);
    expect(durations.originalMs).toBeGreaterThan(0);
    expect(durations.pitMs).toBeGreaterThan(0);
    expect(recorded.calls.map((c) => [c.phase, c.args])).toEqual([
      ["original", [TEST_CLASS_NAME, "firstCase,secondCase"]],
      ["suite", []],
      ["pit", [CLASS_NAME]],
    ]);
    expect(new Set(recorded.calls.map((c) => c.outDir)).size).toBe(3);
  });

  it("sends a tar that differs from the base only by the candidate file, and keeps the inputs as artifacts", async () => {
    const { result, recorded } = await run();
    const { verdict } = verdictOf(result);
    const sent = readTar(recorded.calls[0]?.sourceTar ?? new Uint8Array(), SOURCE_TAR_LIMITS);
    const base = readTar(BASE_TAR, SOURCE_TAR_LIMITS);
    expect(changedFiles(base, sent)).toEqual([TEST_PATH]);
    expect(await directoryTreeHash(sent)).toBe(await directoryTreeHash(base));
    expect(sent.find((e) => e.path === TEST_PATH)?.data.toString("utf8")).toBe(recorded.input.candidate.content);
    expect(recorded.calls[0]?.sourceTar).toBe(recorded.calls[2]?.sourceTar);
    const names = verdict.artifacts.map((a) => a.path);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("source.tar");
    expect(names).toContain("candidate.java");
    expect(names).toContain("pit/pit/mutations.xml");
    expect(names).toContain(`original/original-1/TEST-${TEST_CLASS_FQN}.xml`);
    const sourceArtifact = verdict.artifacts.find((a) => a.path === "source.tar");
    expect(sourceArtifact?.sha256).toBe(createHash("sha256").update(readFileSync(join(recorded.input.outDir, "source.tar"))).digest("hex"));
    expect(readFileSync(join(recorded.input.outDir, "candidate.java"), "utf8")).toBe(recorded.input.candidate.content);
  });

  it("rejects at the policy stage without starting a container", async () => {
    const bad = candidateOf(javaSource({ members: `${FIRST_METHOD}\n${methodWith("Thread.sleep(5);", "slow")}` }));
    const { result, recorded } = await run({ candidate: bad });
    const { verdict } = verdictOf(result);
    expect(verdict).toMatchObject({ passed: false, stage: "policy", runs: [], suite: null, mutations: [] });
    expect(verdict.policyFindings.map((f) => f.rule)).toContain("thread-sleep");
    expect(verdict.reasons.some((r) => r.startsWith("thread-sleep:"))).toBe(true);
    expect(recorded.calls).toEqual([]);
  });

  it("rejects a cluster that does not match the baseline or the candidate", async () => {
    const wrongStatus: Cluster = { ...CLUSTER, mutations: [refOf(4, "SURVIVED")] };
    const first = verdictOf((await run({ cluster: wrongStatus })).result).verdict;
    expect(first).toMatchObject({ passed: false, stage: "policy" });
    expect(first.reasons[0]).toMatch(/not a SURVIVED mutation of the baseline/);
    const other = verdictOf((await run({ cluster: { ...CLUSTER, id: "other" } })).result).verdict;
    expect(other.reasons[0]).toMatch(/does not belong to this cluster/);
    const noCount = verdictOf((await run({ baselineTests: 0 })).result).verdict;
    expect(noCount.reasons[0]).toMatch(/test count/);
  });

  describe("original stage", () => {
    it("reports a compile error with the compiler's own words", async () => {
      const { verdict } = verdictOf((await run({ original: originalPhase({ compile: 1 }) })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "original", runs: [] });
      expect(verdict.reasons[0]).toMatch(/does not compile/);
      expect(verdict.reasons[0]).toMatch(/cannot find symbol/);
    });

    it("reports a failing test with its message", async () => {
      const failing = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()", outcome: "fail", message: "expected: &lt;a&gt; but was: &lt;b&gt;" }, { name: "secondCase()" }]);
      const { verdict } = verdictOf((await run({ original: originalPhase({ runs: [failing, failing, failing], exits: [1, 1, 1] }) })).result);
      expect(verdict.stage).toBe("original");
      expect(verdict.reasons.join("\n")).toMatch(/run 1: 1 failure\(s\) and 0 error\(s\).*firstCase\(\): expected: <a> but was: <b>/);
      expect(verdict.runs).toHaveLength(3);
    });

    it("reports errors and skipped tests", async () => {
      const broken = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()", outcome: "error" }, { name: "secondCase()", outcome: "skip" }]);
      const { verdict } = verdictOf((await run({ original: originalPhase({ runs: [broken, broken, broken], exits: [1, 1, 1] }) })).result);
      const text = verdict.reasons.join("\n");
      expect(text).toMatch(/1 error\(s\)/);
      expect(text).toMatch(/1 test\(s\) were skipped/);
    });

    it("rejects a test that passes the first time and fails the second", async () => {
      const good = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
      const flaky = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()", outcome: "fail" }, { name: "secondCase()" }]);
      const { verdict } = verdictOf((await run({ original: originalPhase({ runs: [good, flaky, good], exits: [0, 1, 0] }) })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "original" });
      expect(verdict.reasons.join("\n")).toMatch(/run 2: 1 failure/);
    });

    it("rejects runs that execute different tests", async () => {
      const good = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
      const fewer = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }]);
      const different = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }, { name: "thirdCase()" }]);
      const a = verdictOf((await run({ original: originalPhase({ runs: [good, fewer, good] }) })).result).verdict;
      expect(a.reasons.join("\n")).toMatch(/flaky: run 2 ran 1 tests, run 1 ran 2/);
      const b = verdictOf((await run({ original: originalPhase({ runs: [good, different, good] }) })).result).verdict;
      expect(b.reasons.join("\n")).toMatch(/flaky: run 2 ran different tests/);
    });

    it("rejects a run that produced no report or never started", async () => {
      const good = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
      const { verdict } = verdictOf((await run({ original: originalPhase({ runs: [good, null, good], exits: [0, 1, 0] }) })).result);
      expect(verdict.reasons.join("\n")).toMatch(/run 2: no surefire report/);
      const missing = phaseOf("original", [["compile", 0], ["surefire-1", 0]], { [`original-1/TEST-${TEST_CLASS_FQN}.xml`]: good });
      const never = verdictOf((await run({ original: missing })).result).verdict;
      expect(never.reasons.join("\n")).toMatch(/run 2 never started/);
    });

    it("rejects zero tests and new test methods that did not run", async () => {
      const none = surefireXml(TEST_CLASS_FQN, []);
      const zero = verdictOf((await run({ original: originalPhase({ runs: [none, none, none] }) })).result).verdict;
      expect(zero.reasons.join("\n")).toMatch(/ran no tests/);
      const onlyFirst = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }]);
      const absent = verdictOf((await run({ original: originalPhase({ runs: [onlyFirst, onlyFirst, onlyFirst] }) })).result).verdict;
      expect(absent.reasons.join("\n")).toMatch(/new test method\(s\) did not run: secondCase/);
    });

    it("runs each new method on its own and rejects one that fails alone", async () => {
      const alone = surefireXml(TEST_CLASS_FQN, [{ name: "secondCase()", outcome: "fail", message: "state from firstCase is missing" }]);
      const { verdict } = verdictOf((await run({ original: originalPhase({ singles: [surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }]), alone], singleExits: [0, 1] }) })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "original" });
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(/method secondCase run on its own: it fails when it is the only test that runs.*state from firstCase is missing/);
    });

    it("rejects a single-method run that never happened, has no report, ran other tests or was skipped", async () => {
      const both = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
      const skipped = surefireXml(TEST_CLASS_FQN, [{ name: "secondCase()", outcome: "skip" }]);
      const first = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }]);
      const cases: Array<[OriginalOptions, RegExp]> = [
        [{ singleMethods: ["firstCase"] }, /method secondCase run on its own: the run never happened/],
        [{ singles: [first, null], singleExits: [0, 1] }, /method secondCase run on its own: no surefire report/],
        [{ singles: [both, both] }, /method firstCase run on its own: other tests ran as well: secondCase\(\)/],
        [{ singles: [first, skipped] }, /method secondCase run on its own: 1 test\(s\) were skipped/],
        [{ singles: [first, surefireXml(TEST_CLASS_FQN, [])] }, /method secondCase run on its own: no test ran/],
      ];
      for (const [options, pattern] of cases) {
        const { verdict } = verdictOf((await run({ original: originalPhase(options) })).result);
        expect(verdict.stage).toBe("original");
        expect(verdict.reasons.join("\n")).toMatch(pattern);
      }
    });

    it("gives the original phase extra time for each single run", async () => {
      const { recorded } = await run();
      const original = recorded.calls.find((c) => c.phase === "original");
      const suite = recorded.calls.find((c) => c.phase === "suite");
      expect(original?.timeoutMs).toBe(DEFAULT_TIMEOUTS.originalMs + 2 * SINGLE_RUN_ALLOWANCE_MS);
      expect(suite?.timeoutMs).toBe(DEFAULT_TIMEOUTS.suiteMs);
    });

    it("runs no single-method list for a name that is listed twice, once per method name", () => {
      const method = { name: "firstCase", parameterized: false, line: 1, text: "", assertionCount: 1 };
      expect(singleRunMethods([method, { ...method, line: 9 }, { ...method, name: "secondCase" }]).map((m) => m.name)).toEqual(["firstCase", "secondCase"]);
    });

    it("rejects other test classes running and an unexplained non-zero exit", async () => {
      const good = surefireXml(TEST_CLASS_FQN, TWO_TESTS);
      const phase = originalPhase({ runs: [good, good, good], exits: [0, 0, 2] });
      const extra = phaseOf("original", phase.steps.map((s) => [s.name, s.exitCode] as [string, number]), {
        ...Object.fromEntries(phase.files.map((f) => [f.path, f.data.toString("utf8")])),
        "original-1/TEST-a.Stray.xml": surefireXml("a.Stray", [{ name: "x()" }]),
      });
      const { verdict } = verdictOf((await run({ original: extra })).result);
      const text = verdict.reasons.join("\n");
      expect(text).toMatch(/other test classes ran as well: original-1\/TEST-a.Stray.xml/);
      expect(text).toMatch(/run 3: maven exited with 2 although the report is clean/);
    });
  });

  describe("suite stage", () => {
    it("rejects a failing build or check with the log", async () => {
      const { verdict } = verdictOf((await run({ suite: suitePhase({ exit: 1 }) })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "suite" });
      expect(verdict.suite?.exitCode).toBe(1);
      expect(verdict.reasons.join("\n")).toMatch(/checkstyle violation/);
    });

    function suiteWithLog(log: string): PhaseCompleted {
      const base = suitePhase({ exit: 1 });
      const files = Object.fromEntries(base.files.map((f) => [f.path, f.data.toString("utf8")]));
      return phaseOf("suite", [["verify", 1]], { ...files, "logs/verify.log": log });
    }

    const RUNNING = Array.from({ length: 40 }, (_, i) => `[INFO] Running org.apache.commons.validator.Validator${i}ExceptionTest`);

    it("gives the Checkstyle line that names the candidate, not the Maven chatter before it", async () => {
      const line = `[ERROR] src/test/java/org/x/${TEST_CLASS_NAME}.java:[60,31] (naming) MethodName: Name 'IBAN_CHECK_DIGIT' must match pattern '^[a-z][a-zA-Z0-9]*$'.`;
      const log = [...RUNNING, "[ERROR] Failed to execute goal maven-checkstyle-plugin", line, "[INFO] BUILD FAILURE"].join("\n");
      const { verdict } = verdictOf((await run({ suite: suiteWithLog(log) })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "suite" });
      expect(verdict.reasons[0]).toContain(line);
      expect(verdict.reasons[0]).not.toContain("ExceptionTest");
    });

    it("falls back to the tail of the log and keeps the excerpt bounded", async () => {
      const tail = suiteWithLog([...RUNNING, "[ERROR] the last line"].join("\n"));
      const fallback = verdictOf((await run({ suite: tail })).result).verdict.reasons[0] ?? "";
      expect(fallback).toContain("the last line");
      expect(fallback).not.toContain("Validator0ExceptionTest");
      const many = Array.from({ length: 100 }, (_, i) => `[ERROR] ${TEST_CLASS_NAME}.java:[${i},1] ${"m".repeat(500)}`).join("\n");
      const bounded = verdictOf((await run({ suite: suiteWithLog(many) })).result).verdict.reasons[0] ?? "";
      expect(bounded.split("\n").length).toBeLessThanOrEqual(21);
      expect(bounded.length).toBeLessThanOrEqual(4100);
    });

    it("names the failing suite tests with their first assertion message", async () => {
      const { verdict } = verdictOf((await run({ suite: suitePhase({ failures: 1, exit: 1 }) })).result);
      expect(verdict.reasons.join("\n")).toMatch(/in the suite: a\.OtherTest \(f0\(\): expected: <1> but was: <2>\)/);
    });

    it("rejects failures in other tests", async () => {
      const { verdict } = verdictOf((await run({ suite: suitePhase({ failures: 2, exit: 1 }) })).result);
      expect(verdict.reasons.join("\n")).toMatch(/2 failure\(s\) and 0 error\(s\) in the suite: a.OtherTest/);
    });

    it("rejects a suite with fewer tests than the baseline plus the new ones", async () => {
      const { verdict } = verdictOf((await run({ suite: suitePhase({ total: BASELINE_TESTS }) })).result);
      expect(verdict.reasons.join("\n")).toMatch(/ran 100 tests, fewer than the 102 expected/);
    });

    it("rejects new tests that the suite skipped or did not list", async () => {
      const skipped = surefireXml(TEST_CLASS_FQN, [{ name: "firstCase()" }, { name: "secondCase()", outcome: "skip" }]);
      const a = verdictOf((await run({ suite: suitePhase({ mine: skipped }) })).result).verdict;
      expect(a.reasons.join("\n")).toMatch(/1 skipped/);
      const base = suitePhase();
      const without = phaseOf("suite", [["verify", 0]], {
        "suite/TEST-a.OtherTest.xml": base.files.find((f) => f.path === "suite/TEST-a.OtherTest.xml")?.data.toString("utf8") ?? "",
      });
      const b = verdictOf((await run({ suite: without })).result).verdict;
      expect(b.reasons.join("\n")).toMatch(/no report for/);
    });

    it("lets baseline skips stand", async () => {
      const skippy = surefireXml("a.OtherTest", [
        ...Array.from({ length: BASELINE_TESTS - 3 }, (_, i) => ({ name: `t${i}()` })),
        ...Array.from({ length: 3 }, (_, i) => ({ name: `s${i}()`, outcome: "skip" as const })),
      ]);
      const phase = phaseOf("suite", [["verify", 0]], {
        "suite/TEST-a.OtherTest.xml": skippy,
        [`suite/TEST-${TEST_CLASS_FQN}.xml`]: surefireXml(TEST_CLASS_FQN, TWO_TESTS),
      });
      const { verdict } = verdictOf((await run({ suite: phase })).result);
      expect(verdict.passed).toBe(true);
      expect(verdict.suite?.skipped).toBe(3);
    });
  });

  describe("pit stage", () => {
    async function pitVerdict(specs: readonly MutationSpec[]) {
      return verdictOf((await run({ pit: xmlFor(specs) })).result).verdict;
    }

    it("credits a kill only to a method added in this round, not to an older method of the same class", async () => {
      const previous = javaSource({ members: FIRST_METHOD });
      const candidate = candidateOf(javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}` }), { previousContent: previous });
      const oldMethodKill = (index: number): MutationSpec => ({ index, status: "KILLED", killingTests: NEW_KILL });
      const original = originalPhase({ singleMethods: ["secondCase"] });
      const rest: MutationSpec[] = [{ index: 4, status: "KILLED" }, { index: 5, status: "TIMED_OUT" }];
      const credited = await run({ candidate, original, pit: xmlFor([oldMethodKill(1), { index: 2, status: "SURVIVED" }, { index: 3, status: "SURVIVED" }, ...rest]) });
      expect(credited.recorded.calls[0]?.args).toEqual([TEST_CLASS_NAME, "secondCase"]);
      const refused = verdictOf(credited.result).verdict;
      expect(refused).toMatchObject({ passed: false, stage: "pit", newlyKilled: [] });
      expect(refused.reasons.join("\n")).toMatch(/killed only by existing tests, not by a test method added in this round/);
      const newKill: MutationSpec = { index: 1, status: "KILLED", killingTests: `${TEST_CLASS_FQN}.secondCase()` };
      const accepted = verdictOf((await run({ candidate, original, pit: xmlFor([newKill, { index: 2, status: "SURVIVED" }, { index: 3, status: "SURVIVED" }, ...rest]) })).result).verdict;
      expect(accepted).toMatchObject({ passed: true, newlyKilled: [keyOf(1)] });
    });

    it("rejects a survivor that only an old test killed", async () => {
      const verdict = await pitVerdict([
        { index: 1, status: "KILLED", killingTests: OLD_KILL },
        { index: 2, status: "NO_COVERAGE" },
        { index: 3, status: "SURVIVED" },
        { index: 4, status: "KILLED" },
        { index: 5, status: "TIMED_OUT" },
      ]);
      expect(verdict).toMatchObject({ passed: false, stage: "pit", newlyKilled: [] });
      expect(verdict.reasons.join("\n")).toMatch(/kills none of the cluster's mutations/);
      expect(verdict.reasons.join("\n")).toMatch(/killed only by existing tests/);
    });

    it("never counts TIMED_OUT, MEMORY_ERROR, RUN_ERROR or NON_VIABLE as a kill", async () => {
      for (const status of ["TIMED_OUT", "MEMORY_ERROR", "RUN_ERROR", "NON_VIABLE"]) {
        const verdict = await pitVerdict([
          { index: 1, status, killingTests: NEW_KILL },
          { index: 2, status },
          { index: 3, status: "SURVIVED" },
          { index: 4, status: "KILLED" },
          { index: 5, status: "TIMED_OUT" },
        ]);
        expect(verdict).toMatchObject({ passed: false, stage: "pit", newlyKilled: [] });
      }
    });

    it("rejects a mutation killed by a test that is not in the new class", async () => {
      const verdict = await pitVerdict([
        { index: 1, status: "KILLED", killingTests: "a.OtherGraveyardTest.x()|org.apache.commons.validator.routines.ISBNValidatorGraveyardTestExtra.y()" },
        { index: 2, status: "SURVIVED" },
        { index: 3, status: "SURVIVED" },
        { index: 4, status: "KILLED" },
        { index: 5, status: "TIMED_OUT" },
      ]);
      expect(verdict.passed).toBe(false);
    });

    it("passes on a single cluster kill even when others survive, and counts kills outside the cluster in newlyKilled", async () => {
      const verdict = await pitVerdict([
        { index: 1, status: "SURVIVED" },
        { index: 2, status: "KILLED", killingTests: NEW_KILL },
        { index: 3, status: "KILLED", killingTests: NEW_KILL },
        { index: 4, status: "KILLED" },
        { index: 5, status: "TIMED_OUT" },
      ]);
      expect(verdict.passed).toBe(true);
      expect(verdict.newlyKilled).toEqual([keyOf(2), keyOf(3)].sort());
    });

    it("rejects a kill outside the cluster alone", async () => {
      const verdict = await pitVerdict([
        { index: 1, status: "SURVIVED" },
        { index: 2, status: "NO_COVERAGE" },
        { index: 3, status: "KILLED", killingTests: NEW_KILL },
        { index: 4, status: "KILLED" },
        { index: 5, status: "TIMED_OUT" },
      ]);
      expect(verdict.passed).toBe(false);
      expect(verdict.newlyKilled).toEqual([keyOf(3)]);
    });

    it("fails when a mutation that used to be killed is no longer killed", async () => {
      for (const status of ["SURVIVED", "TIMED_OUT", "RUN_ERROR", "NO_COVERAGE"]) {
        const verdict = await pitVerdict([
          { index: 1, status: "KILLED", killingTests: NEW_KILL },
          { index: 2, status: "SURVIVED" },
          { index: 3, status: "SURVIVED" },
          { index: 4, status },
          { index: 5, status: "TIMED_OUT" },
        ]);
        expect(verdict).toMatchObject({ passed: false, stage: "pit" });
        expect(verdict.reasons.join("\n")).toMatch(new RegExp(`regression: .* was KILLED and is now ${status}`));
      }
    });

    it("fails when a baseline mutation is missing from the report or a new one appears", async () => {
      const missing = await pitVerdict(KILLS_CLUSTER.filter((s) => s.index !== 3));
      expect(missing.passed).toBe(false);
      expect(missing.reasons.join("\n")).toMatch(/1 baseline mutation\(s\) are missing/);
      const extra = await pitVerdict([...KILLS_CLUSTER, { index: 9, status: "SURVIVED" }]);
      expect(extra.passed).toBe(false);
      expect(extra.reasons.join("\n")).toMatch(/1 mutation\(s\) in the PIT report are not in the baseline/);
    });

    it("fails when PIT did not finish a mutation", async () => {
      const verdict = await pitVerdict(KILLS_CLUSTER.map((s) => (s.index === 5 ? { ...s, status: "NOT_STARTED" } : s)));
      expect(verdict.reasons.join("\n")).toMatch(/did not finish 1 mutation/);
    });

    it("rejects a PIT run that failed, with its log", async () => {
      const failed = phaseOf("pit", [["compile", 0], ["pit", 1]], { "logs/pit.log": "[ERROR] All tests did not pass without mutation\n" });
      const { verdict } = verdictOf((await run({ pit: failed })).result);
      expect(verdict).toMatchObject({ passed: false, stage: "pit" });
      expect(verdict.reasons[0]).toMatch(/All tests did not pass/);
      const noCompile = phaseOf("pit", [["compile", 1]], { "logs/compile.log": "[ERROR] boom\n" });
      expect(verdictOf((await run({ pit: noCompile })).result).verdict.reasons[0]).toMatch(/does not compile for PIT/);
    });
  });

  describe("infrastructure", () => {
    it.each(["original", "suite", "pit"] as const)("reports an infrastructure failure of the %s phase, not a verdict", async (phase) => {
      const failure: PhaseResult = {
        kind: "infrastructure",
        phase,
        reason: "docker-error",
        message: "docker run exited with 125",
        containerName: "c",
        durationMs: 1,
        stderrTail: "",
      };
      const { result } = await run({ [phase]: failure });
      expect(infrastructureOf(result)).toMatchObject({ stage: phase, reason: "docker-error", message: "docker run exited with 125" });
    });

    it.each([
      ["original", "timeout", /did not finish within \d+ minutes/],
      ["suite", "out-of-memory", /ran out of memory \(exit 137\)/],
      ["pit", "output-too-large", /produced far more output than allowed/],
      ["pit", "timeout", /same phase passes on the baseline without it/],
    ] as const)("turns a hang, memory exhaustion or output flood of the %s phase (%s) into a rejection for the Writer", async (phase, reason, pattern) => {
      const failure: PhaseResult = { kind: "infrastructure", phase, reason, message: "killed", containerName: "c", durationMs: 1, stderrTail: "" };
      const { result } = await run({ [phase]: failure });
      const { verdict } = verdictOf(result);
      expect(verdict).toMatchObject({ passed: false, stage: phase });
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(pattern);
    });

    it("leaves a docker or output problem of the container as an infrastructure error", async () => {
      for (const reason of ["docker-missing", "docker-error", "truncated-stream", "malformed-archive", "malformed-output", "job-failed"] as const) {
        const failure: PhaseResult = { kind: "infrastructure", phase: "suite", reason, message: "x", containerName: "c", durationMs: 1, stderrTail: "" };
        expect(infrastructureOf((await run({ suite: failure })).result)).toMatchObject({ stage: "suite", reason });
      }
    });

    it("reports a git failure", async () => {
      const { result, recorded } = await run({ gitFails: true });
      expect(infrastructureOf(result)).toMatchObject({ reason: "git-error" });
      expect(recorded.calls).toEqual([]);
    });

    it("reports a base tree that does not hash to what git says", async () => {
      const { result } = await run({ gitTree: "0".repeat(40) });
      expect(infrastructureOf(result)).toMatchObject({ reason: "base-tree-mismatch" });
    });

    it("reports an unreadable base archive", async () => {
      const { deps, input } = scenario();
      const broken: VerifierDeps = { ...deps, git: { ...deps.git, archive: async () => Buffer.from("not a tar") } };
      expect(infrastructureOf(await verifyCandidate(broken, input))).toMatchObject({ reason: "malformed-archive" });
    });

    it("reports malformed tool output instead of judging it", async () => {
      const cases: Array<[Scenario, string]> = [
        [{ pit: "<mutations><mutation" }, "pit"],
        [{ pit: phaseOf("pit", [["compile", 0], ["pit", 0]], {}) }, "pit"],
        [{ original: phaseOf("original", [["compile", 0], ["surefire-1", 0], ["surefire-2", 0], ["surefire-3", 0]], { [`original-1/TEST-${TEST_CLASS_FQN}.xml`]: "<testsuite" }) }, "original"],
        [{ suite: phaseOf("suite", [["verify", 0]], { "suite/TEST-a.B.xml": "garbage" }) }, "suite"],
      ];
      for (const [options, stage] of cases) {
        const { result } = await run(options);
        expect(infrastructureOf(result)).toMatchObject({ stage, reason: "malformed-output" });
      }
    });
  });
});

describe("parseSurefireReport", () => {
  it("reads a report with failures, errors, skips and CDATA", () => {
    const report = parseSurefireReport(
      surefireXml("a.B", [{ name: "one()" }, { name: "two()", outcome: "fail" }, { name: "three()", outcome: "error" }, { name: "four()", outcome: "skip" }]),
      "x",
    );
    expect(report).toMatchObject({ suite: "a.B", tests: 4, failures: 1, errors: 1, skipped: 1 });
    expect(report.cases.map((c) => c.outcome)).toEqual(["passed", "failed", "error", "skipped"]);
    expect(report.cases[1]?.message).toBe("expected: <1> but was: <2>");
  });

  it("reads a suite without test cases", () => {
    expect(parseSurefireReport(surefireXml("a.B", []), "x")).toMatchObject({ tests: 0, cases: [] });
  });

  it.each([
    ["a header that disagrees with the cases", surefireXml("a.B", [{ name: "one()" }]).replace('tests="1"', 'tests="2"')],
    ["failure counts that disagree", surefireXml("a.B", [{ name: "one()" }]).replace('failures="0"', 'failures="1"')],
    ["a missing count", surefireXml("a.B", []).replace(' skipped="0"', "")],
    ["a non-numeric count", surefireXml("a.B", []).replace('tests="0"', 'tests="many"')],
    ["a nameless case", '<testsuite name="a" tests="1" errors="0" skipped="0" failures="0"><testcase classname="a"/></testsuite>'],
    ["no testsuite", "<testsuites/>"],
    ["truncated XML", "<testsuite name='a' tests='0'"],
    ["a DOCTYPE", `<!DOCTYPE x [<!ENTITY e "1">]>${surefireXml("a.B", [])}`],
    ["an empty file", ""],
  ])("rejects %s", (_label, xml) => {
    expect(() => parseSurefireReport(xml, "x")).toThrow();
  });
});

describe("evaluatePit helpers", () => {
  it("recognizes the new class in the shapes PIT writes", () => {
    const cls = "org.x.NewGraveyardTest";
    for (const name of [
      `${cls}.m()`,
      `${cls}.m(${cls})`,
      `[engine:junit-jupiter]/[class:${cls}]/[method:m()]`,
      `${cls}$Nested.m()`,
      `${cls}`,
      `old.Test.x()|${cls}.m()`.split("|")[1] ?? "",
    ]) {
      expect(isNewTestName(name, cls)).toBe(true);
    }
    for (const name of [`${cls}Extra.m()`, `other.${cls}.m()`, `x${cls}.m()`, "org.x.New.m()", "", `${cls}2.m()`]) {
      expect(isNewTestName(name, cls)).toBe(false);
    }
  });

  it("credits a killing test only when it traces to a method added in this round", () => {
    const cls = "org.x.NewGraveyardTest";
    const added = new Set(["added"]);
    for (const name of [`${cls}.added()`, `${cls}.added(${cls})`, `[engine:junit-jupiter]/[class:${cls}]/[method:added()]`, `[engine:junit-jupiter]/[class:${cls}]/[test-template:added(int)]/[test-template-invocation:#1]`]) {
      expect(isNewMethodKill(name, cls, added)).toBe(true);
    }
    for (const name of [`${cls}.older()`, `${cls}`, `${cls}Extra.added()`, `other.Test.added()`, ""]) {
      expect(isNewMethodKill(name, cls, added)).toBe(false);
    }
  });

  it("matches test case names to methods, including parameterized ones", () => {
    const plain = { name: "firstCase", parameterized: false, line: 1, text: "", assertionCount: 1 };
    const param = { ...plain, name: "each", parameterized: true };
    expect(caseBelongsTo(plain, "firstCase()")).toBe(true);
    expect(caseBelongsTo(plain, "firstCase")).toBe(true);
    expect(caseBelongsTo(plain, "firstCase(String)[1]")).toBe(true);
    expect(caseBelongsTo(plain, "firstCaseTwo()")).toBe(false);
    expect(caseBelongsTo(plain, "[1] a")).toBe(false);
    expect(caseBelongsTo(param, "[1] a")).toBe(true);
    expect(caseBelongsTo(param, "each(String)[2]")).toBe(true);
  });

  it("returns outcomes for the cluster and for every change", () => {
    const report = parseMutationsXml(xmlFor(KILLS_CLUSTER)).mutations;
    const evaluation = evaluatePit({ cluster: CLUSTER, testClass: TEST_CLASS_FQN, newMethods: ["firstCase", "secondCase"], baseline: baselineMutations, report });
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.clusterKilled).toEqual([keyOf(1)]);
    expect(evaluation.outcomes.map((o) => o.key).sort()).toEqual([keyOf(1), keyOf(2), keyOf(3)].sort());
  });

  it("refuses an empty baseline for the class", () => {
    const evaluation = evaluatePit({ cluster: CLUSTER, testClass: TEST_CLASS_FQN, newMethods: ["firstCase"], baseline: [], report: baselineMutations });
    expect(evaluation.reasons.join("\n")).toMatch(/holds no mutations/);
  });
});

describe("directoryTreeHash agrees with git", () => {
  it("hashes src/main exactly as git does, including executables, nesting and sort order", async () => {
    const repo = makeTempDir("gitsource");
    dirs.push(repo);
    makeRepo(repo);
    const files: Record<string, string> = {
      "src/main/java/a/B.java": "class B {}\n",
      "src/main/java/a.txt": "dot\n",
      "src/main/java/a-b/C.java": "class C {}\n",
      "src/main/java/a/b/D.java": "class D {}\n",
      "src/main/run.sh": "#!/bin/sh\n",
      "src/main/resources/m.properties": "k=v\n",
      "src/test/java/T.java": "class T {}\n",
      "README.md": "x\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["update-index", "--chmod=+x", "src/main/run.sh"]);
    git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "tree"]);
    const commit = git(repo, ["rev-parse", "HEAD"]);
    const source = createGitSource(repo);
    const archive = await source.archive(commit);
    const entries = readTar(archive, SOURCE_TAR_LIMITS);
    expect(await directoryTreeHash(entries)).toBe(await source.tree(commit, "src/main"));
    expect(await directoryTreeHash(entries, "src/test")).toBe(git(repo, ["rev-parse", `${commit}:src/test`]));
    const changed = await directoryTreeHash(entries.map((e) => (e.path === "src/main/java/a/B.java" ? { ...e, data: Buffer.from("class B { }\n") } : e)));
    expect(changed).not.toBe(await source.tree(commit, "src/main"));
    await expect(source.archive("main")).rejects.toThrow(/full lowercase SHA/);
    expect(addCommit(repo, "later.txt")).not.toBe(commit);
  }, 60_000);
});

describe("tree comparison", () => {
  it("lists added, removed and changed files, and notices a mode change", () => {
    const before = readTar(writeTar([entry("a.txt", "1"), entry("b.txt", "2"), entry("c.sh", "3")]), SOURCE_TAR_LIMITS);
    const after = readTar(writeTar([entry("a.txt", "1"), entry("b.txt", "changed"), entry("d.txt", "4"), entry("c.sh", "3", 0o755)]), SOURCE_TAR_LIMITS);
    expect(changedFiles(before, after)).toEqual(["b.txt", "c.sh", "d.txt"]);
    expect(changedFiles(before, before)).toEqual([]);
  });

  it("uses the base commit constant the candidates carry", () => {
    expect(BASE_COMMIT).toHaveLength(40);
  });
});
