import { describe, expect, it } from "vitest";
import { createClaudeCliProvider, type CliRunner } from "../../src/agents/claude-cli-provider.js";
import { MAX_AGENT_MODEL_CALLS } from "../../src/agents/run-agent.js";
import {
  CONTRACT_KINDS,
  DEFAULT_TRIAGER_MODEL,
  TRIAGER_FINAL_SCHEMA,
  TRIAGER_TOOL_NAMES,
  TriagerError,
  buildTriagerTools,
  checkBrief,
  codeLikeLiterals,
  literalFactsOf,
  renderTriagerInput,
  wrongChecksumWarnings,
  runTriager,
  triagerModel,
  triagerSpec,
} from "../../src/agents/triager.js";
import { parseTestBrief, type CostRecord, type TestBrief } from "../../src/contracts.js";
import { ScriptedProvider, finalTurn, makeBrief, makeCluster, makeDocs, toolTurn } from "../helpers/agent-fixtures.js";

const MODEL = "claude-sonnet-5-5";
const METHOD = "public boolean isValid(final String code) { return code != null; }";

function run(provider: ScriptedProvider) {
  return runTriager({ cluster: makeCluster(), methodSource: METHOD, docs: makeDocs(), item: "item-1", provider, model: MODEL });
}

const toolNames = (): string[] => buildTriagerTools(makeDocs()).map((t) => t.name);

describe("triager configuration", () => {
  it("defaults to claude-sonnet-5-5 and reads TRIAGER_MODEL", () => {
    expect(DEFAULT_TRIAGER_MODEL).toBe("claude-sonnet-5-5");
    expect(triagerModel({})).toBe("claude-sonnet-5-5");
    expect(triagerModel({ TRIAGER_MODEL: "  other-model " })).toBe("other-model");
    expect(triagerModel({ TRIAGER_MODEL: "" })).toBe("claude-sonnet-5-5");
  });

  it("exposes a spec for agentStep that names exactly the read-only tools", () => {
    const spec = triagerSpec(MODEL);
    expect(spec).toMatchObject({ id: "triager", model: MODEL });
    expect(spec.tools).toEqual([...TRIAGER_TOOL_NAMES]);
    expect(toolNames()).toEqual([...TRIAGER_TOOL_NAMES]);
    for (const tool of buildTriagerTools(makeDocs())) expect(tool.annotations?.readOnly).toBe(true);
    expect(spec.instructions).toMatch(/Do not assume the implementation is correct/);
    expect(spec.instructions).toMatch(/likely_equivalent/);
    expect(spec.instructions).toMatch(/check_code/);
  });

  it("describes the brief in a schema that requires every field", () => {
    expect(TRIAGER_FINAL_SCHEMA["required"]).toEqual([
      "clusterId", "decision", "deferReason", "behaviorAtRisk", "contract", "mutationAssessments", "suggestedCases",
    ]);
  });

  it("renders the cluster, the mutations with their status, and the method", () => {
    const text = renderTriagerInput(makeCluster(), METHOD);
    expect(text).toContain("Cluster cluster-1");
    expect(text).toContain("key m1");
    expect(text).toContain("NEGATE_CONDITIONALS");
    expect(text).toContain("[SURVIVED]");
    expect(text).toContain(METHOD);
  });
});

describe("triager tools", () => {
  const tools = new Map(buildTriagerTools(makeDocs()).map((t) => [t.name, t]));
  const call = async (name: string, args: Record<string, unknown>): Promise<any> =>
    (tools.get(name) as { execute: (a: unknown, c: unknown) => unknown }).execute(args, {});

  it("lists sources", async () => {
    const result = await call("list_sources", {});
    expect(result.sources.map((s: { id: string }) => s.id)).toContain("javadoc-ISBNValidator");
    expect(result.sources[0]).toHaveProperty("kind");
  });

  it("searches by words and ranks lines with more matching words first", async () => {
    const result = await call("search_sources", { query: "check digit correct" });
    expect(result.matches[0]).toMatchObject({ sourceId: "javadoc-ISBNValidator", line: 2 });
    expect(await call("search_sources", { query: "?" })).toEqual({ matches: [] });
  });

  it("reads a slice of a source and refuses an unknown one", async () => {
    const result = await call("read_source", { id: "javadoc-ISBNValidator", start: 2, lines: 1 });
    expect(result).toMatchObject({ start: 2, end: 2, totalLines: 5 });
    expect(result.text).toContain("Validate an ISBN-10 or ISBN-13 code");
    await expect(call("read_source", { id: "nope" })).rejects.toThrow(/unknown source/);
  });

  it("returns the existing tests only", async () => {
    const result = await call("read_existing_tests", {});
    expect(result.tests).toHaveLength(1);
    expect(result.tests[0]).toMatchObject({ id: "test-ISBNValidatorTest", truncated: false });
  });

  it("checks code with the independent oracle", async () => {
    const good = await call("check_code", { text: "0306406152" });
    expect(good.satisfies).toContain("isbn10");
    const bad = await call("check_code", { text: "0306406153" });
    expect(bad.failsChecksum).toContain("isbn10");
    expect(bad.findings.find((f: { scheme: string }) => f.scheme === "isbn10").expectedCheck).toBe("2");
  });

  it("checks several literals in one call", async () => {
    const result = await call("check_code", { texts: ["0306406152", "0306406153"] });
    expect(result.results).toHaveLength(2);
    expect(result.results[0].satisfies).toContain("isbn10");
    expect(result.results[1].findings.find((f: { scheme: string }) => f.scheme === "isbn10").corrected).toBe("0306406152");
  });

  it.each([
    ["neither text nor texts", {}],
    ["both text and texts", { text: "0306406152", texts: ["0306406152"] }],
    ["an empty list", { texts: [] }],
    ["a list with a non-string", { texts: ["0306406152", 5] }],
    ["too many texts", { texts: Array.from({ length: 21 }, () => "0306406152") }],
  ])("refuses %s and names the correct usage", async (_name, args) => {
    await expect(call("check_code", args)).rejects.toThrow(/Correct usage: check_code needs `text`.*texts/s);
  });

  it("adds the correct usage to an error of any other tool", async () => {
    await expect(call("read_source", { id: "nope" })).rejects.toThrow(/unknown source[\s\S]*Correct usage: read_source needs a string `id`/);
  });
});

describe("literal facts", () => {
  const brief = (cases: Array<{ input: string; expected: string; rationale: string }>, behaviorAtRisk = "The ISBN check digit must be verified.") => {
    const parsed = parseTestBrief(makeBrief({ suggestedCases: cases, behaviorAtRisk }), makeCluster());
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const WRONG = "0306406153";
  const RIGHT = "0306406152";

  it("extracts code-like strings from quoted text, bare tokens and whole fields", () => {
    expect(codeLikeLiterals(RIGHT)).toEqual([RIGHT]);
    expect(codeLikeLiterals(`isValid("${RIGHT}") returns true`)).toContain(RIGHT);
    expect(codeLikeLiterals(`Check ${RIGHT} and ${WRONG}.`)).toEqual(expect.arrayContaining([RIGHT, WRONG]));
    expect(codeLikeLiterals("DE89 3704 0044 0532 0130 00")).toContain("DE89 3704 0044 0532 0130 00");
    expect(codeLikeLiterals("hello world")).toEqual(["hello world"]);
    expect(codeLikeLiterals("")).toEqual([]);
  });

  it("attaches the oracle's facts for every code-like string, even if the model never called check_code", () => {
    const facts = literalFactsOf(brief([{ input: WRONG, expected: "false", rationale: `Compare with ${RIGHT}.` }]));
    expect(facts.map((f) => [f.caseNumber, f.field, f.literal])).toEqual([
      [1, "input", WRONG],
      [1, "rationale", RIGHT],
    ]);
    expect(facts[0]?.explanation.failsChecksum).toContain("isbn10");
    expect(facts[1]?.explanation.satisfies).toContain("isbn10");
  });

  it("warns the Writer when the rationale presents a string with a wrong checksum as valid", () => {
    const b = brief([{ input: WRONG, expected: "true", rationale: "A ten character code with a valid check digit that is accepted." }]);
    const warnings = wrongChecksumWarnings(b, makeCluster(), literalFactsOf(b));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`"${WRONG}"`);
    expect(warnings[0]).toContain(`"${RIGHT}"`);
    expect(warnings[0]).toMatch(/presents it as having a valid check digit/);
  });

  it("warns, without the accusation, when the case is about something else", () => {
    const b = brief([{ input: WRONG, expected: "false", rationale: "Rejects codes that are too short after stripping." }]);
    const warnings = wrongChecksumWarnings(b, makeCluster(), literalFactsOf(b));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/does not isolate it/);
    expect(warnings[0]).not.toMatch(/presents it/);
  });

  it("does not warn for a deliberately wrong check digit, a correct string or a scheme the case is not about", () => {
    const deliberate = brief([{ input: WRONG, expected: "false", rationale: "Only the check digit is wrong." }]);
    expect(wrongChecksumWarnings(deliberate, makeCluster(), literalFactsOf(deliberate))).toEqual([]);
    const correct = brief([{ input: RIGHT, expected: "true", rationale: "A valid check digit is accepted." }]);
    expect(wrongChecksumWarnings(correct, makeCluster(), literalFactsOf(correct))).toEqual([]);
    const other = { ...makeCluster(), className: "org.example.Widget", method: "accepts" };
    const unrelated = brief([{ input: WRONG, expected: "true", rationale: "A numeric id is accepted." }], "Numeric ids are accepted.");
    expect(wrongChecksumWarnings(unrelated, other, literalFactsOf(unrelated))).toEqual([]);
  });

  it("puts the facts and the warnings on the result of a run", async () => {
    const answer = makeBrief({ suggestedCases: [{ input: WRONG, expected: "true", rationale: "A code with a valid check digit is accepted." }] });
    const result = await run(new ScriptedProvider(MODEL, [finalTurn(MODEL, answer)]));
    expect(result.brief.decision).toBe("write");
    expect(result.literalFacts.map((f) => f.literal)).toEqual([WRONG]);
    expect(result.writerWarnings).toHaveLength(1);
    expect(result.warnings).toEqual(result.writerWarnings);
  });

  it("keeps the facts of a deferral but sends the Writer no warning, because no test is written", async () => {
    const answer = makeBrief({ decision: "defer", deferReason: "no contract", suggestedCases: [{ input: WRONG, expected: "true", rationale: "A valid check digit is accepted." }] });
    const result = await run(new ScriptedProvider(MODEL, [finalTurn(MODEL, answer)]));
    expect(result.brief.decision).toBe("defer");
    expect(result.literalFacts.map((f) => f.literal)).toEqual([WRONG]);
    expect(result.writerWarnings).toEqual([]);
  });
});

describe("runTriager through OmegaRuntime", () => {
  it("runs the tool loop and returns a verified brief", async () => {
    const provider = new ScriptedProvider(MODEL, [
      toolTurn(MODEL, "list_sources", {}),
      toolTurn(MODEL, "search_sources", { query: "check digit" }),
      toolTurn(MODEL, "check_code", { text: "0306406153" }),
      finalTurn(MODEL, makeBrief()),
    ]);
    const result = await run(provider);
    expect(result.brief.decision).toBe("write");
    expect(result.brief.contract).toHaveLength(1);
    expect(result.warnings).toEqual([]);
    expect(result.modelCalls).toBe(4);
    expect(result.servedModels).toEqual([MODEL]);

    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual([...TRIAGER_TOOL_NAMES]);
    const lastMessages = provider.requests[3]?.messages ?? [];
    const toolResults = lastMessages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(toolResults).toHaveLength(3);
    expect(toolResults[0]).toContain("javadoc-ISBNValidator");
    expect(toolResults[2]).toContain("isbn10");
  });

  it("sends the instructions and the cluster to the model", async () => {
    const provider = new ScriptedProvider(MODEL, [finalTurn(MODEL, makeBrief())]);
    await run(provider);
    const request = provider.requests[0];
    const system = request?.messages.find((m) => m.role === "system");
    expect(String(system?.content)).toContain("Do not assume the implementation is correct");
    expect(JSON.stringify(request?.messages)).toContain("key m2");
  });

  it("stops at the turn limit instead of looping", async () => {
    const provider = new ScriptedProvider(MODEL, [toolTurn(MODEL, "list_sources", {})], true);
    await expect(run(provider)).rejects.toMatchObject({ name: "TriagerError", message: expect.stringMatching(/limit/) });
    expect(provider.requests.length).toBeLessThanOrEqual(MAX_AGENT_MODEL_CALLS);
    expect(MAX_AGENT_MODEL_CALLS).toBe(8);
  });

  it("lets the model see a tool error and recover", async () => {
    const provider = new ScriptedProvider(MODEL, [
      toolTurn(MODEL, "read_source", { id: "missing" }),
      finalTurn(MODEL, makeBrief()),
    ]);
    const result = await run(provider);
    expect(result.brief.decision).toBe("write");
    const toolMessage = provider.requests[1]?.messages.find((m) => m.role === "tool");
    expect(String(toolMessage?.content)).toMatch(/unknown source/);
  });

  it("never injects runtime budget text that tells the model to stop using tools", async () => {
    const names = ["list_sources", "search_sources", "read_existing_tests", "list_sources", "read_existing_tests", "list_sources", "read_existing_tests"];
    const steps = [...names.map((name, i) => toolTurn(MODEL, name, name === "search_sources" ? { query: "digit" } : {}, `call-${i}`)), finalTurn(MODEL, makeBrief())];
    const provider = new ScriptedProvider(MODEL, steps);
    await run(provider);
    expect(provider.requests).toHaveLength(8);
    for (const request of provider.requests) {
      expect(JSON.stringify(request.messages)).not.toMatch(/\[BUDGET\]|STOP exploring|parallel tool calls/);
      expect(request.tools.map((t) => t.name)).toContain("check_code");
    }
  });

  it("returns the correct usage to a call with the wrong argument name, and the model can recover", async () => {
    const provider = new ScriptedProvider(MODEL, [
      toolTurn(MODEL, "check_code", { literal: "0306406153" }),
      toolTurn(MODEL, "check_code", { texts: ["0306406153"] }),
      finalTurn(MODEL, makeBrief()),
    ]);
    await run(provider);
    const refused = provider.requests[1]?.messages.filter((m) => m.role === "tool").map((m) => String(m.content)).join("\n");
    expect(refused).toMatch(/Correct usage: check_code needs `text`/);
    const accepted = provider.requests[2]?.messages.filter((m) => m.role === "tool").map((m) => String(m.content)).at(-1);
    expect(accepted).toContain("isbn10");
  });

  it("does not run a tool call that breaks the tool's schema", async () => {
    const provider = new ScriptedProvider(MODEL, [
      toolTurn(MODEL, "search_sources", { query: 42 }),
      finalTurn(MODEL, makeBrief()),
    ]);
    await run(provider);
    const toolMessage = provider.requests[1]?.messages.find((m) => m.role === "tool");
    expect(String(toolMessage?.content)).toMatch(/query|string|invalid/i);
  });

  it.each([
    ["an answer that is not JSON", "Here is my brief: it is fine."],
    ["a brief for another cluster", makeBrief({ clusterId: "other" })],
    ["a brief missing an assessment", makeBrief({ mutationAssessments: [{ key: "m1", assessment: "uncertain", reason: "r" }] })],
    ["a brief with an unknown field", { ...makeBrief(), extra: true }],
    ["a defer without a reason", makeBrief({ decision: "defer", deferReason: null })],
  ])("fails with a TriagerError for %s", async (_name, answer) => {
    const provider = new ScriptedProvider(MODEL, [finalTurn(MODEL, answer)]);
    await expect(run(provider)).rejects.toBeInstanceOf(TriagerError);
  });

  it("accepts a fenced JSON answer from a plain API model", async () => {
    const provider = new ScriptedProvider(MODEL, [finalTurn(MODEL, "```json\n" + JSON.stringify(makeBrief()) + "\n```")]);
    expect((await run(provider)).brief.decision).toBe("write");
  });

  it("wraps a provider failure and refuses a provider for another model", async () => {
    await expect(run(new ScriptedProvider(MODEL, [new Error("network down")]))).rejects.toBeInstanceOf(TriagerError);
    await expect(run(new ScriptedProvider("someone-else", [finalTurn(MODEL, makeBrief())]))).rejects.toThrow(/serves someone-else/);
  });

  it("does not retry a failed call", async () => {
    const provider = new ScriptedProvider(MODEL, [new Error("HTTP 503 upstream"), finalTurn(MODEL, makeBrief())]);
    await expect(run(provider)).rejects.toBeInstanceOf(TriagerError);
    expect(provider.requests).toHaveLength(1);
  });
});

describe("checkBrief", () => {
  const parse = (over: Partial<Record<keyof TestBrief, unknown>> = {}): TestBrief => {
    const parsed = parseTestBrief(makeBrief(over), makeCluster());
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };

  it("keeps verified quotes and a write decision", () => {
    const checked = checkBrief(parse(), makeDocs());
    expect(checked.brief.decision).toBe("write");
    expect(checked.warnings).toEqual([]);
  });

  it("drops a quote that is not in the source and defers when nothing verified remains", () => {
    const brief = parse({ contract: [{ sourceId: "javadoc-ISBNValidator", quote: "rejects every code containing the letter Q", location: "x" }] });
    const checked = checkBrief(brief, makeDocs());
    expect(checked.brief.decision).toBe("defer");
    expect(checked.brief.deferReason).toMatch(/No documented contract/);
    expect(checked.brief.contract).toEqual([]);
    expect(checked.brief.suggestedCases).toEqual([]);
    expect(checked.warnings.join(" ")).toMatch(/not found/);
  });

  it("drops a quote citing an unknown source", () => {
    const checked = checkBrief(parse({ contract: [{ sourceId: "ghost", quote: "returning true only when the check digit", location: "x" }] }), makeDocs());
    expect(checked.brief.decision).toBe("defer");
    expect(checked.warnings.join(" ")).toMatch(/unknown source/);
  });

  it("defers when the only support is the implementation or its comments", () => {
    for (const [id, quote] of [
      ["implementation-ISBNValidator", "return code != null;"],
      ["comments-ISBNValidator", "strip hyphens before checking"],
    ] as const) {
      const checked = checkBrief(parse({ contract: [{ sourceId: id, quote, location: "x" }] }), makeDocs());
      expect(checked.brief.decision).toBe("defer");
      expect(checked.brief.contract).toHaveLength(1);
    }
    expect(CONTRACT_KINDS).toEqual(["javadoc", "specification", "established-test"]);
  });

  it("accepts a specification or an established test as the contract", () => {
    for (const [id, quote] of [
      ["reference-wiki-isbn", "weighted sum of the ten digits is divisible by eleven"],
      ["test-ISBNValidatorTest", 'assertFalse(validator.isValid("0306406153"))'],
    ] as const) {
      expect(checkBrief(parse({ contract: [{ sourceId: id, quote, location: "x" }] }), makeDocs()).brief.decision).toBe("write");
    }
  });

  it("defers when every mutation is likely equivalent", () => {
    const assessments = [
      { key: "m1", assessment: "likely_equivalent", reason: "dead branch" },
      { key: "m2", assessment: "likely_equivalent", reason: "same result" },
    ];
    const checked = checkBrief(parse({ mutationAssessments: assessments }), makeDocs());
    expect(checked.brief.decision).toBe("defer");
    expect(checked.brief.deferReason).toMatch(/equivalent/);
  });

  it("keeps a defer decision and still removes unverified quotes", () => {
    const checked = checkBrief(
      parse({ decision: "defer", deferReason: "no contract", contract: [{ sourceId: "ghost", quote: "some invented quotation", location: "x" }] }),
      makeDocs(),
    );
    expect(checked.brief.decision).toBe("defer");
    expect(checked.brief.deferReason).toBe("no contract");
    expect(checked.brief.contract).toEqual([]);
  });
});

describe("triager over the Claude CLI provider", () => {
  it("emits one cost record per model call, including tool turns", async () => {
    const answers = [
      { tool_call: { name: "list_sources", arguments: {} } },
      { final: makeBrief() },
    ];
    let index = 0;
    const runner: CliRunner = async () => ({
      exitCode: 0,
      stderr: "",
      timedOut: false,
      failure: null,
      stdout: JSON.stringify({
        is_error: false,
        subtype: "success",
        total_cost_usd: 0.01,
        session_id: `s${index}`,
        structured_output: answers[index++],
        modelUsage: { [MODEL]: { inputTokens: 10, outputTokens: 5, costUSD: 0.01 } },
      }),
    });
    const costs: CostRecord[] = [];
    const provider = createClaudeCliProvider({
      model: MODEL,
      finalSchemas: { triager: TRIAGER_FINAL_SCHEMA },
      maxBudgetUsd: 1,
      item: "item-9",
      onCost: (r) => costs.push(r),
      runner,
      executable: "/fixed/claude",
    });
    const result = await runTriager({ cluster: makeCluster(), methodSource: METHOD, docs: makeDocs(), item: "item-9", provider, model: MODEL });
    expect(result.brief.decision).toBe("write");
    expect(result.modelCalls).toBe(2);
    expect(costs.map((c) => [c.agent, c.item, c.outcome, c.costUsd])).toEqual([
      ["triager", "item-9", "ok", 0.01],
      ["triager", "item-9", "ok", 0.01],
    ]);
  });
});
