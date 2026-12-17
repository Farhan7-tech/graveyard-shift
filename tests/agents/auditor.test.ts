import { describe, expect, it } from "vitest";
import {
  AUDITOR_FINAL_SCHEMA,
  AuditorInputError,
  AuditorModelConflictError,
  DEFAULT_AUDITOR_MODEL,
  applyQuoteRules,
  assertModelSeparation,
  auditorModel,
  auditorSpec,
  checkDigitFacts,
  modelKey,
  renderAuditorInput,
  runAuditor,
  validateAuditorInput,
  type AuditorInput,
  type AuditorRun,
} from "../../src/agents/auditor.js";
import { createClaudeCliProvider, type CliRunner } from "../../src/agents/claude-cli-provider.js";
import { parseAuditVerdict, type AuditQuote, type CostRecord } from "../../src/contracts.js";
import { sha256Hex } from "../../src/sources/config.js";
import { ScriptedProvider, finalTurn, makeDoc, makeDocs } from "../helpers/agent-fixtures.js";

const AUDITOR = "claude-opus-5-5";
const WRITER = "claude-sonnet-5-5";

const CANDIDATE = [
  "class ISBNValidatorGraveyardTest {",
  "  @Test void rejectsWrongCheckDigit() {",
  '    assertFalse(validator.isValid("0306406153"));',
  '    assertTrue(validator.isValid("0306406152"));',
  "  }",
  "}",
].join("\n");

function makeInput(over: Partial<AuditorInput> = {}): AuditorInput {
  const docs = makeDocs();
  const byId = (id: string) => docs.find((d) => d.id === id)!;
  return {
    candidateContent: CANDIDATE,
    assertions: [
      { assertionId: "A1", line: 3, code: 'assertFalse(validator.isValid("0306406153"));' },
      { assertionId: "A2", line: 4, code: 'assertTrue(validator.isValid("0306406152"));' },
    ],
    classSource: byId("implementation-ISBNValidator"),
    javadoc: byId("javadoc-ISBNValidator"),
    sourceComments: byId("comments-ISBNValidator"),
    references: [byId("reference-wiki-isbn")],
    existingTests: [byId("test-ISBNValidatorTest")],
    ...over,
  };
}

const JAVADOC_QUOTE = { sourceId: "javadoc-ISBNValidator", quote: "returning true only when the check digit is correct", location: "isValid" };
const IMPL_QUOTE = { sourceId: "implementation-ISBNValidator", quote: "return code != null;", location: "isValid" };
const COMMENT_QUOTE = { sourceId: "comments-ISBNValidator", quote: "strip hyphens before checking", location: "comment" };
const TEST_QUOTE = { sourceId: "test-ISBNValidatorTest", quote: 'assertTrue(validator.isValid("0306406152"))', location: "line 1" };
const REF_QUOTE = { sourceId: "reference-wiki-isbn", quote: "divisible by eleven", location: "ISBN-10" };

type Entry = { assertionId: string; expected?: string; quotes?: unknown[]; explanation?: string; disposition?: string };

function answer(entries: Entry[]): { assertions: unknown[] } {
  return {
    assertions: entries.map((e) => ({
      assertionId: e.assertionId,
      expected: e.expected ?? "the code is rejected",
      quotes: e.quotes ?? [JAVADOC_QUOTE],
      explanation: e.explanation ?? "The Javadoc states it.",
      disposition: e.disposition ?? "SUPPORTED",
    })),
  };
}

const supportedBoth = (): { assertions: unknown[] } => answer([{ assertionId: "A1" }, { assertionId: "A2" }]);

function run(provider: ScriptedProvider, input = makeInput(), over: Partial<AuditorRun> = {}) {
  return runAuditor({ input, provider, model: AUDITOR, writerModel: WRITER, writerServedModels: [WRITER], item: "item-1", ...over });
}

const verdictOf = async (entries: unknown, input = makeInput()) =>
  (await run(new ScriptedProvider(AUDITOR, [finalTurn(AUDITOR, entries)]), input)).verdict;

describe("model separation", () => {
  it("defaults to claude-opus-5-5 and reads AUDITOR_MODEL", () => {
    expect(DEFAULT_AUDITOR_MODEL).toBe("claude-opus-5-5");
    expect(auditorModel({})).toBe("claude-opus-5-5");
    expect(auditorModel({ AUDITOR_MODEL: "x-model" })).toBe("x-model");
  });

  it("compares models by a normalised key", () => {
    expect(modelKey(" Claude-Opus-5-5[1m] ")).toBe("claude-opus-5-5");
    expect(modelKey("claude-opus-5-5-20251101")).toBe("claude-opus-5-5");
  });

  it.each([
    ["the writer's configured model", WRITER, WRITER, []],
    ["a model served in the writer's session", "claude-haiku-5", WRITER, ["claude-haiku-5"]],
    ["an alias of the writer's model", "claude-sonnet-5-5-20251101", WRITER, []],
    ["an empty model", "  ", WRITER, []],
  ])("refuses %s", (_name, auditor, writer, served) => {
    expect(() => assertModelSeparation(auditor, writer, served)).toThrow(AuditorModelConflictError);
  });

  it("accepts a different model", () => {
    expect(() => assertModelSeparation(AUDITOR, WRITER, [WRITER, "claude-haiku-5"])).not.toThrow();
  });

  it("refuses to run, without calling the model, when the Auditor model equals the Writer's", async () => {
    const provider = new ScriptedProvider(WRITER, [finalTurn(WRITER, supportedBoth())]);
    await expect(run(provider, makeInput(), { model: WRITER })).rejects.toBeInstanceOf(AuditorModelConflictError);
    expect(provider.requests).toHaveLength(0);
  });

  it("refuses when any model served in the writer's session is the Auditor's", async () => {
    const provider = new ScriptedProvider(AUDITOR, [finalTurn(AUDITOR, supportedBoth())]);
    await expect(run(provider, makeInput(), { writerServedModels: [WRITER, AUDITOR] })).rejects.toBeInstanceOf(AuditorModelConflictError);
    expect(provider.requests).toHaveLength(0);
  });

  it("fails closed when the call was served by a writer model after all", async () => {
    const provider = new ScriptedProvider(AUDITOR, [{ content: JSON.stringify(supportedBoth()), metadata: { servedModels: [WRITER] } }]);
    const { verdict } = await run(provider);
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/not independent/);
  });

  it("refuses a provider that serves another model", async () => {
    await expect(run(new ScriptedProvider("other", []))).rejects.toBeInstanceOf(AuditorInputError);
  });
});

describe("input", () => {
  it("has no field for the writer's text or the brief: extra fields are refused at run time", () => {
    for (const field of ["writerReasoning", "brief", "triageBrief", "writerOutput"]) {
      const input = { ...makeInput(), [field]: "secret reasoning" } as unknown as AuditorInput;
      expect(() => validateAuditorInput(input)).toThrow(/accepts no field/);
    }
  });

  it("rejects an empty candidate, no assertions, duplicate ids and a doc of the wrong kind", () => {
    expect(() => validateAuditorInput(makeInput({ candidateContent: " " }))).toThrow(AuditorInputError);
    expect(() => validateAuditorInput(makeInput({ assertions: [] }))).toThrow(/no assertions/);
    const a = { assertionId: "A1", line: 1, code: "x" };
    expect(() => validateAuditorInput(makeInput({ assertions: [a, a] }))).toThrow(/Duplicate assertion/);
    expect(() => validateAuditorInput(makeInput({ assertions: [{ ...a, code: " " }] }))).toThrow(AuditorInputError);
    expect(() => validateAuditorInput(makeInput({ classSource: makeDoc("x", "javadoc", "t") }))).toThrow(/implementation/);
    expect(() => validateAuditorInput(makeInput({ references: [makeDoc("x", "established-test", "t")] }))).toThrow(/specification/);
    expect(() => validateAuditorInput(makeInput({ existingTests: [makeDoc("javadoc-ISBNValidator", "established-test", "t")] }))).toThrow(/Duplicate source/);
  });

  it("puts the candidate, assertions, sources and check-digit facts in the prompt, and nothing else", async () => {
    const provider = new ScriptedProvider(AUDITOR, [finalTurn(AUDITOR, supportedBoth())]);
    await run(provider);
    const request = provider.requests[0];
    expect(request?.tools).toEqual([]);
    const text = JSON.stringify(request?.messages);
    for (const part of ["CANDIDATE TEST", sha256Hex(CANDIDATE), "id A1, line 3", "[source id=javadoc-ISBNValidator kind=javadoc", "reference-wiki-isbn", "CHECK-DIGIT FACTS"]) {
      expect(text).toContain(part);
    }
    expect(text).toContain("fails isbn10 (correct check");
  });

  it("derives check-digit facts for every distinct string literal", () => {
    const facts = checkDigitFacts(CANDIDATE + '\nString again = "0306406153"; String s = "hello";');
    expect(facts).toHaveLength(3);
    expect(facts[0]).toContain('"0306406153" (line 3, 7)');
    expect(facts[0]).toContain('fails isbn10 (correct check "2")');
    expect(facts[1]).toContain("satisfies isbn10");
    expect(facts[2]).toContain("No check-digit scheme");
    expect(renderAuditorInput(makeInput(), "abc")).toContain("(sha256 abc)");
  });

  it("describes the answer in a schema and exposes a spec without tools", () => {
    expect(AUDITOR_FINAL_SCHEMA["required"]).toEqual(["assertions"]);
    expect(auditorSpec(AUDITOR)).toMatchObject({ id: "auditor", model: AUDITOR, tools: [] });
    expect(auditorSpec(AUDITOR).instructions).toMatch(/independent/);
  });
});

describe("runAuditor program checks", () => {
  it("returns SUPPORTED with verified quotes, the candidate hash and the llm-judgement label", async () => {
    const result = await run(new ScriptedProvider(AUDITOR, [finalTurn(AUDITOR, supportedBoth())]));
    const { verdict } = result;
    expect(verdict.overall).toBe("SUPPORTED");
    expect(verdict.failClosedReason).toBeNull();
    expect(verdict.label).toBe("llm-judgement");
    expect(verdict.model).toBe(AUDITOR);
    expect(verdict.candidateSha256).toBe(sha256Hex(CANDIDATE));
    expect(verdict.assertions.map((a) => [a.assertionId, a.line, a.disposition])).toEqual([["A1", 3, "SUPPORTED"], ["A2", 4, "SUPPORTED"]]);
    expect(verdict.assertions[0]?.quotes[0]).toMatchObject({ verified: true, sourceKind: "javadoc" });
    expect(parseAuditVerdict(verdict).ok).toBe(true);
    expect(result.modelCalls).toBe(1);
  });

  it.each([
    ["a specification quote", REF_QUOTE],
    ["an established-test quote", TEST_QUOTE],
  ])("accepts %s as support", async (_name, quote) => {
    const verdict = await verdictOf(answer([{ assertionId: "A1", quotes: [quote] }, { assertionId: "A2", quotes: [quote] }]));
    expect(verdict.overall).toBe("SUPPORTED");
  });

  it.each([
    ["only the implementation", [IMPL_QUOTE]],
    ["only source comments", [COMMENT_QUOTE]],
    ["implementation and comments", [IMPL_QUOTE, COMMENT_QUOTE]],
    ["no quote", []],
  ])("downgrades SUPPORTED from %s to UNSUPPORTED", async (_name, quotes) => {
    const verdict = await verdictOf(answer([{ assertionId: "A1", quotes }, { assertionId: "A2" }]));
    expect(verdict.assertions[0]?.disposition).toBe("UNSUPPORTED");
    expect(verdict.assertions[0]?.explanation).toMatch(/program check: Downgraded/);
    expect(verdict.assertions[1]?.disposition).toBe("SUPPORTED");
    expect(verdict.overall).toBe("UNSUPPORTED");
  });

  it.each([
    ["a quote that is not in the source", { ...JAVADOC_QUOTE, quote: "returning false whenever the digit is odd" }],
    ["a quote from an unknown source", { ...JAVADOC_QUOTE, sourceId: "ghost" }],
    ["a quote shorter than twelve characters", { ...JAVADOC_QUOTE, quote: "check digit" }],
  ])("downgrades SUPPORTED with %s to UNCERTAIN", async (_name, bad) => {
    const verdict = await verdictOf(answer([{ assertionId: "A1", quotes: [bad] }, { assertionId: "A2" }]));
    expect(verdict.assertions[0]?.disposition).toBe("UNCERTAIN");
    expect(verdict.overall).toBe("UNCERTAIN");
  });

  it("downgrades when a good quote is accompanied by a fabricated one", async () => {
    const fake = { ...JAVADOC_QUOTE, quote: "never appears anywhere in the documentation" };
    const verdict = await verdictOf(answer([{ assertionId: "A1", quotes: [JAVADOC_QUOTE, fake] }, { assertionId: "A2" }]));
    expect(verdict.assertions[0]?.disposition).toBe("UNCERTAIN");
    expect(verdict.assertions[0]?.quotes.map((q) => q.verified)).toEqual([true, false]);
  });

  it("keeps CONTRADICTS only with a verified documentation quote", async () => {
    const kept = await verdictOf(answer([{ assertionId: "A1", disposition: "CONTRADICTS" }, { assertionId: "A2" }]));
    expect(kept.assertions[0]?.disposition).toBe("CONTRADICTS");
    expect(kept.overall).toBe("CONTRADICTS");
    const weak = await verdictOf(answer([{ assertionId: "A1", disposition: "CONTRADICTS", quotes: [IMPL_QUOTE] }, { assertionId: "A2" }]));
    expect(weak.assertions[0]?.disposition).toBe("UNCERTAIN");
  });

  it("passes UNSUPPORTED and UNCERTAIN through and combines them by the contract rules", async () => {
    const verdict = await verdictOf(answer([{ assertionId: "A1", disposition: "UNCERTAIN", quotes: [] }, { assertionId: "A2", disposition: "UNSUPPORTED", quotes: [] }]));
    expect(verdict.assertions.map((a) => a.disposition)).toEqual(["UNCERTAIN", "UNSUPPORTED"]);
    expect(verdict.overall).toBe("UNSUPPORTED");
  });

  it("applyQuoteRules is the single place these rules live", () => {
    const q = (sourceKind: AuditQuote["sourceKind"], verified: boolean): AuditQuote => ({ sourceId: "s", quote: "q", location: "l", sourceKind, verified });
    expect(applyQuoteRules("SUPPORTED", [q("javadoc", true)], 0).disposition).toBe("SUPPORTED");
    expect(applyQuoteRules("SUPPORTED", [q("implementation", true)], 0).disposition).toBe("UNSUPPORTED");
    expect(applyQuoteRules("SUPPORTED", [q("javadoc", true), q("javadoc", false)], 1).disposition).toBe("UNCERTAIN");
    expect(applyQuoteRules("UNSUPPORTED", [], 0)).toEqual({ disposition: "UNSUPPORTED", note: null });
  });
});

describe("runAuditor coverage and malformed output", () => {
  it("marks an assertion the model skipped UNCERTAIN and sets a fail-closed reason", async () => {
    const verdict = await verdictOf(answer([{ assertionId: "A1" }]));
    expect(verdict.assertions.map((a) => a.disposition)).toEqual(["SUPPORTED", "UNCERTAIN"]);
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/not audited: A2/);
  });

  it.each([
    ["a duplicated assertion", answer([{ assertionId: "A1" }, { assertionId: "A1" }, { assertionId: "A2" }]), /more than once/],
    ["an unknown assertion", answer([{ assertionId: "A1" }, { assertionId: "A2" }, { assertionId: "A9" }]), /unknown assertion/],
  ])("fails closed on %s", async (_name, entries, reason) => {
    const verdict = await verdictOf(entries);
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(reason);
    expect(verdict.assertions.every((a) => a.disposition === "UNCERTAIN")).toBe(true);
  });

  it.each([
    ["text that is not JSON", "I think everything is fine."],
    ["an extra top-level field", { ...supportedBoth(), note: "hi" }],
    ["a bad disposition", answer([{ assertionId: "A1", disposition: "PROBABLY" }, { assertionId: "A2" }])],
    ["a quote without a location", answer([{ assertionId: "A1", quotes: [{ sourceId: "s", quote: "q" }] }, { assertionId: "A2" }])],
    ["an empty explanation", answer([{ assertionId: "A1", explanation: " " }, { assertionId: "A2" }])],
    ["a non-array assertions field", { assertions: "none" }],
  ])("fails closed on %s", async (_name, entries) => {
    const verdict = await verdictOf(entries);
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/Invalid Auditor output/);
    expect(verdict.assertions).toHaveLength(2);
    expect(parseAuditVerdict(verdict).ok).toBe(true);
  });

  it("fails closed when the run errors", async () => {
    const { verdict } = await run(new ScriptedProvider(AUDITOR, [new Error("connection reset")]));
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/run failed/);
  });

  it("fails closed when the model keeps asking for tools it does not have", async () => {
    const provider = new ScriptedProvider(AUDITOR, [{ content: "", toolCalls: [{ id: "t", name: "x", arguments: {} }] }], true);
    const { verdict } = await run(provider);
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(provider.requests.length).toBeLessThanOrEqual(8);
  });
});

describe("auditor over the Claude CLI provider", () => {
  const cliRunner = (body: Record<string, unknown>): CliRunner => async () => ({
    exitCode: 0,
    stderr: "",
    timedOut: false,
    failure: null,
    stdout: JSON.stringify({ is_error: false, session_id: "sess", ...body }),
  });

  const provider = (runner: CliRunner, costs: CostRecord[]) =>
    createClaudeCliProvider({
      model: AUDITOR,
      finalSchemas: { auditor: AUDITOR_FINAL_SCHEMA },
      maxBudgetUsd: 2,
      item: "item-7",
      onCost: (r) => costs.push(r),
      runner,
      executable: "/fixed/claude",
    });

  it("audits through the CLI and records the cost under the auditor agent", async () => {
    const costs: CostRecord[] = [];
    const runner = cliRunner({
      total_cost_usd: 0.4,
      structured_output: { final: supportedBoth() },
      modelUsage: { [AUDITOR]: { inputTokens: 5, outputTokens: 6, costUSD: 0.4 } },
    });
    const { verdict, servedModels } = await runAuditor({
      input: makeInput(), provider: provider(runner, costs), model: AUDITOR, writerModel: WRITER, writerServedModels: [WRITER], item: "item-7",
    });
    expect(verdict.overall).toBe("SUPPORTED");
    expect(servedModels).toEqual([AUDITOR]);
    expect(costs.map((c) => [c.agent, c.item, c.configuredModel, c.costUsd])).toEqual([["auditor", "item-7", AUDITOR, 0.4]]);
  });

  it("fails closed with UNCERTAIN when the CLI times out, and still records the call", async () => {
    const costs: CostRecord[] = [];
    const runner: CliRunner = async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true, failure: null });
    const { verdict } = await runAuditor({
      input: makeInput(), provider: provider(runner, costs), model: AUDITOR, writerModel: WRITER, writerServedModels: [], item: "item-7",
    });
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/did not finish/);
    expect(costs[0]).toMatchObject({ outcome: "timeout", costSource: "unknown" });
  });

  it("fails closed when the CLI served a writer model", async () => {
    const costs: CostRecord[] = [];
    const runner = cliRunner({
      total_cost_usd: 0.1,
      structured_output: { final: supportedBoth() },
      modelUsage: { [WRITER]: { inputTokens: 1, outputTokens: 1, costUSD: 0.1 } },
    });
    const { verdict } = await runAuditor({
      input: makeInput(), provider: provider(runner, costs), model: AUDITOR, writerModel: WRITER, writerServedModels: [], item: "item-7",
    });
    expect(verdict.overall).toBe("UNCERTAIN");
    expect(verdict.failClosedReason).toMatch(/not independent/);
  });
});
