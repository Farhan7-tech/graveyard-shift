/**
 * The Triager: an Omega agent that studies one cluster of surviving mutations and returns a TestBrief.
 *
 * Two ways to give it the evidence, chosen by the provider's capability:
 *  - a provider with real tool calls (the API route) investigates through read-only tools, at most eight turns;
 *  - the Claude CLI route runs without tools: the message carries a complete evidence packet like the Auditor's
 *    (the cluster under short labels M1..Mn, the mutated method with its mutated lines marked, Javadoc, comments,
 *    the class, the existing tests, reference excerpts and check-digit facts) and the model answers in one turn.
 *    A model that was offered tools through a prompt protocol first tried its native tools, which do not exist.
 *
 * Its brief is re-checked by program: every contract quote must exist in the pinned sources, a brief to write a test
 * needs at least one verified quote from documentation, a specification or an established test, and a suggested
 * literal must not fail the check digit of the scheme it relies on. An invalid brief, a quote that is not found or a
 * wrong check digit gets ONE correction turn that shows the precise problems; then the brief is accepted or the
 * Triager has failed (an agent failure, which is not a deferral).
 */
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ToolDefinition } from "@future-agi/omega-core";
import { compareCodeUnits } from "../compare.js";
import { parseTestBrief, type Cluster, type Quote, type SourceDoc, type SourceKind, type TestBrief } from "../contracts.js";
import { isRecord } from "../json.js";
import { explainLiteral, type LiteralExplanation, type SchemeFinding } from "../oracle/check-digits.js";
import { extractJavaStringLiterals } from "../oracle/java-literals.js";
import { excerptText, relevanceTerms, type Term } from "../sources/excerpt.js";
import { verifyQuote } from "../sources/quote.js";
import { referenceBudget, renderDoc } from "./auditor.js";
import { AgentRunError, MAX_AGENT_MODEL_CALLS, parseJsonAnswer, runAgentOnce } from "./run-agent.js";

export const TRIAGER_AGENT_ID = "triager";
export const TRIAGER_MODEL_VARIABLE = "TRIAGER_MODEL";
export const DEFAULT_TRIAGER_MODEL = "claude-sonnet-5-5";
export const TRIAGER_TOOL_NAMES = ["list_sources", "search_sources", "read_source", "read_existing_tests", "check_code"] as const;

/** Source kinds whose quotes establish a documented contract. */
export const CONTRACT_KINDS: readonly SourceKind[] = ["javadoc", "specification", "established-test"];

const MAX_SEARCH_RESULTS = 12;
const MAX_READ_LINES = 150;
const DEFAULT_READ_LINES = 60;
const MAX_LINE_CHARS = 300;
const MAX_TEST_CHARS_EACH = 12_000;
const MAX_TEST_CHARS_TOTAL = 48_000;

export class TriagerError extends Error {
  override readonly name = "TriagerError";
}

/** The configured Triager model: TRIAGER_MODEL, else the default. */
export function triagerModel(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[TRIAGER_MODEL_VARIABLE];
  return configured === undefined || configured.trim() === "" ? DEFAULT_TRIAGER_MODEL : configured.trim();
}

export const TRIAGER_INSTRUCTIONS = [
  "You are the Triager of a crew that strengthens Java unit tests. You receive one cluster of mutations of a single method that the existing tests do not catch.",
  "Your job is to find the behavior at risk and say what a new test must pin down, using documentation as the contract.",
  "",
  "How to work:",
  "1. Use the tools. Call list_sources first, then search_sources and read_source to find documentation that states what the method must do (Javadoc, specifications, established tests). Call read_existing_tests to see what the current tests already check and work out why they miss each mutation.",
  "2. Do not assume the implementation is correct. The code is evidence of what it does, not of what it should do. A contract must come from documentation, a specification or an established test, never from the implementation alone.",
  "3. Assess every mutation in the cluster. Say 'distinguishable' when some input makes the mutated method behave differently from the original in a way the contract defines. Say 'likely_equivalent' when no input can tell them apart. Say 'uncertain' when you cannot decide. Give a reason for each.",
  "4. Suggest inputs that isolate the behavior under test. An input that fails for another reason (for example a wrong check digit when you are testing length) will not test what you intend. Never work out a check digit by hand: call check_code with every code-like string you intend to suggest, all at once in its `texts` list, and use the `corrected` form it returns when a checksum is wrong. check_code is available in every turn until you answer.",
  "   After you answer, the program runs the same check on every code-like string in suggestedCases and reports a wrong checksum to the Writer, so an unchecked guess is found out.",
  "5. Quote the contract exactly. Each quote must be copied verbatim from a source you read, with that source's id, and must be at least 12 characters.",
  "6. If no documented contract states the expected behavior, set decision to 'defer' with a deferReason, and do not invent one.",
  "",
  `You have at most ${MAX_AGENT_MODEL_CALLS} model turns including the final answer, and each turn calls ONE tool. Plan them: list_sources (1), search_sources or read_source (up to 3), read_existing_tests (1), check_code on all candidate inputs together (1), then the final answer. Keep the check_code turn; do not spend it on more reading.`,
  "Your final answer is the test brief as JSON in the required schema. Set clusterId to the cluster's id. Use decision 'write' only when a documented contract supports a test, with deferReason null; otherwise 'defer' with a reason.",
].join("\n");

/** The Triager's instructions when its evidence arrives in the message and it has no tools. */
export const TRIAGER_PACKET_INSTRUCTIONS = [
  "You are the Triager of a crew that strengthens Java unit tests. You receive one cluster of mutations of a single method that the existing tests do not catch.",
  "Your job is to find the behavior at risk and say what a new test must pin down, using documentation as the contract.",
  "",
  "You have no tools. Everything you need is in the message: the mutations, the mutated method with line numbers (the mutated lines start with >>), the class's Javadoc and source comments, the class source when it is small, the existing tests, excerpts of the reference texts, and check-digit facts computed by independent algorithms. Never write that a tool was unavailable and do not try to call one.",
  "",
  "How to work:",
  "1. Work out from the existing tests why each mutation survives.",
  "2. Do not assume the implementation is correct. The code is evidence of what it does, not of what it should do. A contract must come from documentation, a specification or an established test, never from the implementation alone.",
  "3. Assess every mutation in the cluster, using its label (M1, M2, ...) as `key`, exactly as written; never use a line, a method name or a long id. Say 'distinguishable' when some input makes the mutated method behave differently from the original in a way the contract defines. Say 'likely_equivalent' when no input can tell them apart. Say 'uncertain' when you cannot decide. Give a reason for each, and one entry for every label.",
  "4. Suggest inputs that isolate the behavior under test. An input that fails for another reason (for example a wrong check digit when you are testing length) will not test what you intend. Never work out a check digit by hand: use a literal from the check-digit facts that satisfies the scheme you rely on, or the correct check character the facts give. After you answer, the program runs the same check on every code-like string in suggestedCases and sends back any wrong checksum.",
  "5. Quote the contract exactly. Each quote must be copied verbatim from a source in the message, with that source's id, and must be at least 12 characters. A long source may be shown as an excerpt: each line starts with its line number and a bar; quote only the text after the bar, never the number.",
  "6. If no documented contract states the expected behavior, set decision to 'defer' with a deferReason, and do not invent one.",
  "",
  "You answer in one turn. Your answer is the test brief as JSON in the required schema. Set clusterId to the cluster's id. Use decision 'write' only when a documented contract supports a test, with deferReason null; otherwise 'defer' with a reason.",
].join("\n");

const STRING = { type: "string" } as const;

/** JSON schema of the Triager's final answer (a TestBrief). */
export const TRIAGER_FINAL_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    clusterId: STRING,
    decision: { type: "string", enum: ["write", "defer"] },
    deferReason: { anyOf: [STRING, { type: "null" }] },
    behaviorAtRisk: STRING,
    contract: {
      type: "array",
      items: {
        type: "object",
        properties: { sourceId: STRING, quote: STRING, location: STRING },
        required: ["sourceId", "quote", "location"],
        additionalProperties: false,
      },
    },
    mutationAssessments: {
      type: "array",
      items: {
        type: "object",
        properties: { key: STRING, assessment: { type: "string", enum: ["distinguishable", "likely_equivalent", "uncertain"] }, reason: STRING },
        required: ["key", "assessment", "reason"],
        additionalProperties: false,
      },
    },
    suggestedCases: {
      type: "array",
      items: {
        type: "object",
        properties: { input: STRING, expected: STRING, rationale: STRING },
        required: ["input", "expected", "rationale"],
        additionalProperties: false,
      },
    },
  },
  required: ["clusterId", "decision", "deferReason", "behaviorAtRisk", "contract", "mutationAssessments", "suggestedCases"],
  additionalProperties: false,
};

/**
 * The Triager as an Omega agent spec, usable in `agentStep`. With tools (a provider that supports them) its tools are
 * built by {@link buildTriagerTools}; without, it gets the evidence packet and no tool.
 */
export function triagerSpec(model: string, withTools = true): AgentSpec {
  return {
    id: TRIAGER_AGENT_ID,
    name: "Triager",
    instructions: withTools ? TRIAGER_INSTRUCTIONS : TRIAGER_PACKET_INSTRUCTIONS,
    model,
    tools: withTools ? [...TRIAGER_TOOL_NAMES] : [],
  };
}

/** The spec of the correction turn: the same instructions as the first turn, and no tool in either mode. */
export function correctionSpec(model: string, withTools: boolean): AgentSpec {
  return { ...triagerSpec(model, withTools), tools: [] };
}

// ---------------------------------------------------------------------------------------------
// Tools (read-only)
// ---------------------------------------------------------------------------------------------

function lines(text: string): string[] {
  return text.split("\n");
}

function terms(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  return [...new Set(words)];
}

interface Hit {
  readonly sourceId: string;
  readonly line: number;
  readonly score: number;
  readonly text: string;
}

function searchDocs(docs: readonly SourceDoc[], query: string): Hit[] {
  const wanted = terms(query);
  if (wanted.length === 0) return [];
  const hits: Hit[] = [];
  for (const doc of docs) {
    lines(doc.text).forEach((text, index) => {
      const lower = text.toLowerCase();
      const score = wanted.filter((t) => lower.includes(t)).length;
      if (score > 0) hits.push({ sourceId: doc.id, line: index + 1, score, text: text.trim().slice(0, MAX_LINE_CHARS) });
    });
  }
  const order = (a: Hit, b: Hit): number => b.score - a.score || compareCodeUnits(a.sourceId, b.sourceId) || a.line - b.line;
  return hits.toSorted(order).slice(0, MAX_SEARCH_RESULTS);
}

function stringArg(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

function intArg(input: JsonObject, key: string, fallback: number, min: number, max: number): number {
  const value = input[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${key} must be an integer`);
  return Math.min(max, Math.max(min, value));
}

function readOnly(description: string): { description: string; annotations: { readOnly: true; risk: "low" } } {
  return { description, annotations: { readOnly: true, risk: "low" } };
}

const NO_ARGUMENTS: JsonObject = { type: "object", properties: {}, additionalProperties: false };

const MAX_CHECK_TEXTS = 20;
const MAX_CHECK_CHARS = 200;

/** The correct call of each tool, shown to the model whenever a call of it is refused. */
const USAGE: Readonly<Record<string, string>> = {
  list_sources: 'list_sources takes no arguments: {"tool_call":{"name":"list_sources","arguments":{}}}',
  search_sources: 'search_sources needs a string `query`: {"tool_call":{"name":"search_sources","arguments":{"query":"check digit"}}}',
  read_source:
    'read_source needs a string `id` from list_sources and may take integer `start` and `lines`: {"tool_call":{"name":"read_source","arguments":{"id":"<source id>","start":1,"lines":60}}}',
  read_existing_tests: 'read_existing_tests takes no arguments: {"tool_call":{"name":"read_existing_tests","arguments":{}}}',
  check_code:
    'check_code needs `text` (one string) or `texts` (a list of up to 20 strings), nothing else: {"tool_call":{"name":"check_code","arguments":{"texts":["<first literal>","<second literal>"]}}}',
};

/**
 * Makes every refusal of a tool name its correct usage: a call that breaks the schema (the runtime asks the
 * tool's `describeInputError` for the text) and an error thrown while the tool runs.
 */
function withUsageOnErrors(tool: ToolDefinition): ToolDefinition {
  const usage = USAGE[tool.name];
  if (usage === undefined) return tool;
  const run = tool.execute;
  const execute: ToolDefinition["execute"] = async (input, context) => {
    try {
      return await run(input, context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw message.includes("Correct usage:") ? error : new Error(`${message}. Correct usage: ${usage}`);
    }
  };
  return {
    ...tool,
    execute,
    describeInputError: (_args: unknown, schemaError: string): string => `${schemaError} Correct usage: ${usage}`,
  };
}

/** Throws an error that carries the tool's correct usage, which the runtime hands back to the model. */
function usageError(tool: string, problem: string): Error {
  return new Error(`${problem}. Correct usage: ${USAGE[tool] ?? tool}`);
}

function checkTexts(input: JsonObject): { texts: string[]; many: boolean } {
  const { text, texts } = input;
  if (text !== undefined && texts !== undefined) throw usageError("check_code", "give either text or texts, not both");
  if (typeof text === "string") return { texts: [text], many: false };
  if (!Array.isArray(texts) || texts.length === 0) throw usageError("check_code", "check_code needs text or a non-empty texts list");
  if (texts.length > MAX_CHECK_TEXTS) throw usageError("check_code", `texts holds ${texts.length} strings; at most ${MAX_CHECK_TEXTS}`);
  const strings = texts.filter((t): t is string => typeof t === "string");
  if (strings.length !== texts.length) throw usageError("check_code", "every entry of texts must be a string");
  return { texts: strings, many: true };
}

function explainForTool(text: string): JsonValue {
  return structuredClone<unknown>(explainLiteral(text.slice(0, MAX_CHECK_CHARS))) as JsonValue;
}

/** The five read-only investigation tools over `docs`. */
export function buildTriagerTools(docs: readonly SourceDoc[]): ToolDefinition[] {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const tests = docs.filter((d) => d.kind === "established-test");
  const listSources: ToolDefinition = {
    name: "list_sources",
    ...readOnly("List the available sources: id, kind, title, location, revision and size."),
    inputSchema: NO_ARGUMENTS,
    execute: (): JsonValue => ({
      sources: docs.map((d) => ({ id: d.id, kind: d.kind, title: d.title, location: d.location, revision: d.revision, lines: lines(d.text).length, chars: d.text.length })),
    }),
  };
  const searchSources: ToolDefinition = {
    name: "search_sources",
    ...readOnly("Search every source for lines containing the words of the query. Returns the best matching lines with source id and line number."),
    inputSchema: { type: "object", properties: { query: STRING }, required: ["query"], additionalProperties: false },
    execute: (input): JsonValue => ({
      matches: searchDocs(docs, stringArg(input, "query")).map((h) => ({ sourceId: h.sourceId, line: h.line, text: h.text })),
    }),
  };
  const readSource: ToolDefinition = {
    name: "read_source",
    ...readOnly(`Read lines of one source. start is 1-based; lines is at most ${MAX_READ_LINES}. Quote text exactly as returned.`),
    inputSchema: {
      type: "object",
      properties: { id: STRING, start: { type: "integer" }, lines: { type: "integer" } },
      required: ["id"],
      additionalProperties: false,
    },
    execute: (input): JsonValue => {
      const id = stringArg(input, "id");
      const doc = byId.get(id);
      if (doc === undefined) throw new Error(`unknown source ${JSON.stringify(id)}; call list_sources`);
      const all = lines(doc.text);
      const start = intArg(input, "start", 1, 1, Math.max(1, all.length));
      const count = intArg(input, "lines", DEFAULT_READ_LINES, 1, MAX_READ_LINES);
      const slice = all.slice(start - 1, start - 1 + count);
      return { id, start, end: start + slice.length - 1, totalLines: all.length, text: slice.join("\n") };
    },
  };
  const readExistingTests: ToolDefinition = {
    name: "read_existing_tests",
    ...readOnly("Read the existing tests of the class, so you can see what is already checked. Long files are cut; use read_source for the rest."),
    inputSchema: NO_ARGUMENTS,
    execute: (): JsonValue => {
      let budget = MAX_TEST_CHARS_TOTAL;
      return {
        tests: tests.map((t) => {
          const take = Math.max(0, Math.min(MAX_TEST_CHARS_EACH, budget));
          budget -= take;
          return { id: t.id, location: t.location, totalLines: lines(t.text).length, text: t.text.slice(0, take), truncated: t.text.length > take };
        }),
      };
    },
  };
  const checkCode: ToolDefinition = {
    name: "check_code",
    ...readOnly("Check literals (an ISBN, IBAN, card number, ...) against independent check-digit algorithms: which schemes each fits, whether its checksum holds, the correct check character and the corrected literal. Pass one string as `text`, or several as `texts` (up to 20) to check all your candidate inputs in one turn. Use it to be sure an input fails or passes for the reason you intend; never compute a check digit by hand."),
    inputSchema: {
      type: "object",
      properties: { text: STRING, texts: { type: "array", items: STRING } },
      additionalProperties: false,
    },
    execute: (input): JsonValue => {
      const { texts, many } = checkTexts(input);
      return many ? { results: texts.map(explainForTool) } : explainForTool(texts[0] ?? "");
    },
  };
  return [listSources, searchSources, readSource, readExistingTests, checkCode].map(withUsageOnErrors);
}

// ---------------------------------------------------------------------------------------------
// Input and checks
// ---------------------------------------------------------------------------------------------

export interface TriagerRun {
  readonly cluster: Cluster;
  /** Source text of the method under test. */
  readonly methodSource: string;
  readonly docs: readonly SourceDoc[];
  readonly item: string;
  readonly provider: ModelProvider;
  /** The configured model; the provider must serve exactly this id. */
  readonly model: string;
  /** True for a provider with real tool calls; false gives the model the complete evidence packet and no tool. */
  readonly withTools: boolean;
}

/** What the independent check-digit oracle says about one code-like string of a suggested case. */
export interface LiteralFact {
  /** 1-based position in `suggestedCases`. */
  readonly caseNumber: number;
  readonly field: "input" | "expected" | "rationale";
  readonly literal: string;
  readonly explanation: LiteralExplanation;
}

export interface TriageResult {
  readonly brief: TestBrief;
  /** What the program changed or noticed after the model answered. */
  readonly warnings: readonly string[];
  /** The oracle's facts about every code-like string in the suggested cases, whether or not the model called check_code. */
  readonly literalFacts: readonly LiteralFact[];
  /** The subset of `warnings` the Writer must see: a suggested case rests on a string with a wrong checksum. */
  readonly writerWarnings: readonly string[];
  /** True when the first answer had problems and a correction turn produced the brief. */
  readonly corrected: boolean;
  readonly modelCalls: number;
  readonly servedModels: readonly string[];
}

const STATUS_NOTE = "SURVIVED: tests ran this code but did not catch the change. NO_COVERAGE: no test ran this code.";

export function renderTriagerInput(cluster: Cluster, methodSource: string): string {
  const mutations = cluster.mutations.map(
    (m) => `- key ${m.key} (${m.displayId}): ${m.mutator} at line ${m.line}: ${m.description} [${m.baselineStatus}]`,
  );
  return [
    `Cluster ${cluster.id}: ${cluster.className}#${cluster.method}${cluster.descriptor}`,
    `Mutations (${STATUS_NOTE})`,
    ...mutations,
    "",
    "Method source:",
    methodSource,
    "",
    `Investigate with the tools, then answer with the test brief for clusterId ${JSON.stringify(cluster.id)}.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// The evidence packet (a provider without tools)
// ---------------------------------------------------------------------------------------------

/** Most characters of the class source shown; a larger class is left out and only its method, Javadoc and tests are shown. */
export const MAX_CLASS_SOURCE_CHARS = 40_000;
const MAX_PACKET_LITERAL_FACTS = 300;
const MAX_PACKET_LITERAL_CHARS = 200;

/** The short label of the mutation at `index` of a cluster: M1, M2, ... The model never sees the 64-character keys. */
export function mutationLabel(index: number): string {
  return `M${index + 1}`;
}

/** The method source (lines start with `N: `) with the mutated lines marked `>>`. */
export function markMutatedLines(methodSource: string, mutatedLines: readonly number[]): string {
  const marked = new Set(mutatedLines);
  return methodSource
    .split("\n")
    .map((line) => {
      const number = /^(\d+): /.exec(line)?.[1];
      return number !== undefined && marked.has(Number(number)) ? `>> ${line}` : `   ${line}`;
    })
    .join("\n");
}

function simpleNameOf(className: string): string {
  const last = className.slice(className.lastIndexOf(".") + 1);
  return last.slice(last.lastIndexOf("$") + 1);
}

/** One line per distinct code-like string literal of the class and its existing tests, from the independent oracle. */
export function packetLiteralFacts(docs: readonly SourceDoc[]): string[] {
  const where = new Map<string, string>();
  for (const doc of docs) {
    if (doc.kind !== "implementation" && doc.kind !== "established-test") continue;
    for (const literal of extractJavaStringLiterals(doc.text)) {
      if (literal.value === "" || literal.value.length > MAX_PACKET_LITERAL_CHARS || where.has(literal.value)) continue;
      where.set(literal.value, `${doc.id} line ${literal.line}`);
    }
  }
  const facts: string[] = [];
  for (const [value, place] of where) {
    const explanation = explainLiteral(value);
    if (explanation.findings.length > 0) facts.push(`- ${JSON.stringify(value)} (${place}): ${explanation.summary}`);
    if (facts.length >= MAX_PACKET_LITERAL_FACTS) break;
  }
  return facts;
}

function renderClassSource(implementation: SourceDoc): string {
  if (implementation.text.length <= MAX_CLASS_SOURCE_CHARS) return renderDoc(implementation);
  return `[source id=${implementation.id} omitted: ${implementation.text.length} characters, over the limit of ${MAX_CLASS_SOURCE_CHARS}; the mutated method is shown above]`;
}

function packetSources(cluster: Cluster, methodSource: string, docs: readonly SourceDoc[]): string[] {
  const implementation = docs.find((d) => d.kind === "implementation");
  const tests = docs.filter((d) => d.kind === "established-test");
  const references = docs.filter((d) => d.kind === "specification");
  const name = simpleNameOf(cluster.className);
  const terms: Term[] = [...relevanceTerms(methodSource, name), { text: cluster.method, weight: 3 }];
  const testBudget = Math.min(MAX_TEST_CHARS_EACH, Math.floor(MAX_TEST_CHARS_TOTAL / Math.max(1, tests.length)));
  const referenceTerms = [...terms, ...relevanceTerms(tests.map((t) => t.text).join("\n"), name)];
  const classPart = implementation === undefined ? [] : [renderClassSource(implementation)];
  return [
    ...docs.filter((d) => d.kind === "javadoc" || d.kind === "source-comment").map((d) => renderDoc(d)),
    ...classPart,
    ...tests.map((d) => renderDoc(d, excerptText(d.text, terms, testBudget))),
    ...references.map((d) => renderDoc(d, excerptText(d.text, referenceTerms, referenceBudget(references.length)))),
  ];
}

/**
 * The Triager's complete message when it has no tools: the cluster under labels, the mutated method with its mutated
 * lines marked, check-digit facts, and every source (Javadoc, comments, class, existing tests, reference excerpts).
 */
export function renderTriagerPacket(input: { readonly cluster: Cluster; readonly methodSource: string; readonly docs: readonly SourceDoc[] }): string {
  const { cluster, methodSource, docs } = input;
  const mutations = cluster.mutations.map(
    (m, index) => `- ${mutationLabel(index)}: ${m.mutator} at line ${m.line}: ${m.description} [${m.baselineStatus}]`,
  );
  return [
    `Cluster ${cluster.id}: ${cluster.className}#${cluster.method}${cluster.descriptor}`,
    `Mutations (${STATUS_NOTE}) Assess each one under its label.`,
    ...mutations,
    "",
    "=== MUTATED METHOD (line numbers; the mutated lines start with >>) ===",
    markMutatedLines(methodSource, cluster.mutations.map((m) => m.line)),
    "",
    "=== CHECK-DIGIT FACTS (independent algorithms; code-like string literals of the class and its existing tests) ===",
    ...packetLiteralFacts(docs),
    "",
    "=== SOURCES ===",
    ...packetSources(cluster, methodSource, docs),
    "",
    `Answer with the test brief for clusterId ${JSON.stringify(cluster.id)}, in one turn, with no tool.`,
  ].join("\n");
}

interface Checked {
  readonly brief: TestBrief;
  readonly warnings: string[];
  /** One precise problem for every quote that was dropped, as the model should read it. */
  readonly dropped: string[];
}

const QUOTE_PREVIEW_CHARS = 120;

function verifyContract(
  brief: TestBrief,
  docs: readonly SourceDoc[],
  warnings: string[],
): { kept: Quote[]; kinds: SourceKind[]; dropped: string[] } {
  const kept: Quote[] = [];
  const kinds: SourceKind[] = [];
  const dropped: string[] = [];
  for (const quote of brief.contract) {
    const doc = docs.find((d) => d.id === quote.sourceId);
    if (doc === undefined) {
      warnings.push(`Dropped a quote citing unknown source ${JSON.stringify(quote.sourceId)}.`);
      dropped.push(`A contract quote cites source ${JSON.stringify(quote.sourceId)}, which is not one of the sources in the message; cite only the id of a source shown there.`);
    } else if (verifyQuote(doc, quote.quote) === null) {
      warnings.push(`Dropped a quote that was not found in ${doc.id}.`);
      dropped.push(
        `The quote ${JSON.stringify(quote.quote.slice(0, QUOTE_PREVIEW_CHARS))} was not found in source ${doc.id}; copy the text verbatim from that source (after the bar of an excerpt line, never the line number), at least 12 characters.`,
      );
    } else {
      kept.push(quote);
      kinds.push(doc.kind);
    }
  }
  return { kept, kinds, dropped };
}

function deferral(brief: TestBrief, contract: Quote[], reason: string): TestBrief {
  return { ...brief, decision: "defer", deferReason: reason, contract, suggestedCases: [] };
}

// ---------------------------------------------------------------------------------------------
// Program-side check of code-like strings in the suggested cases
// ---------------------------------------------------------------------------------------------

const MAX_LITERALS_PER_FIELD = 12;
const MAX_LITERAL_CHARS = 80;
const QUOTED = /"([^"\n]{1,80})"|'([^'\n]{1,80})'/g;
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9-]{4,39}$/;
const MIN_DIGITS = 5;
const CASE_FIELDS = ["input", "expected", "rationale"] as const;

const CHECK_WORD = "(?:check[ -]?(?:digit|sum|character)|checksum)";
const GOOD_WORD = "(?:valid|correct|good)";
/** The rationale presents the checksum as valid. */
const CLAIMS_VALID_CHECK = new RegExp(
  String.raw`\b${GOOD_WORD}\b[^.\n]{0,30}\b${CHECK_WORD}\b|\b${CHECK_WORD}\b[^.\n]{0,30}\b(?:is|are|being)\s+(?:${GOOD_WORD}|fine)\b`,
  "i",
);
const BAD_WORD = String.raw`(?:invalid|wrong|incorrect|bad|broken|mismatch\w*|fails?|failed|failing)`;
/** The rationale says the checksum is deliberately wrong, so a wrong checksum is the point of the case. */
const INTENDS_BAD_CHECK = new RegExp(String.raw`\b${BAD_WORD}\b[^.\n]{0,40}\b${CHECK_WORD}\b|\b${CHECK_WORD}\b[^.\n]{0,40}\b${BAD_WORD}\b`, "i");

function stripOuterQuotes(text: string): string {
  const first = text[0];
  return text.length >= 2 && (first === '"' || first === "'") && text.endsWith(first) ? text.slice(1, -1) : text;
}

const TOKEN_EDGE_CHARS = "\"'`.";

/** Removes every leading and trailing character found in `chars`, in one linear pass. */
function trimEdgeChars(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text.charAt(start))) start++;
  while (end > start && chars.includes(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

/** Strings of a text that could be codes: the whole text, quoted strings, and tokens with at least five digits. */
export function codeLikeLiterals(text: string): string[] {
  const found = new Set<string>();
  const whole = text.trim();
  if (whole.length > 0 && whole.length <= MAX_LITERAL_CHARS) found.add(stripOuterQuotes(whole).trim());
  for (const match of text.matchAll(QUOTED)) found.add((match[1] ?? match[2] ?? "").trim());
  for (const raw of text.split(/[\s,;:()=[\]{}]+/)) {
    const token = trimEdgeChars(raw, TOKEN_EDGE_CHARS);
    if (CODE_TOKEN.test(token) && (token.match(/\d/g) ?? []).length >= MIN_DIGITS) found.add(token);
  }
  found.delete("");
  return [...found].sort(compareCodeUnits).slice(0, MAX_LITERALS_PER_FIELD);
}

/** Facts for every code-like string of every suggested case whose shape fits at least one check-digit scheme. */
export function literalFactsOf(brief: TestBrief): LiteralFact[] {
  const facts: LiteralFact[] = [];
  brief.suggestedCases.forEach((suggested, index) => {
    const seen = new Set<string>();
    for (const field of CASE_FIELDS) {
      for (const literal of codeLikeLiterals(suggested[field])) {
        if (seen.has(literal)) continue;
        seen.add(literal);
        const explanation = explainLiteral(literal);
        if (explanation.findings.length > 0) facts.push({ caseNumber: index + 1, field, literal, explanation });
      }
    }
  });
  return facts;
}

function wordsOf(text: string): Set<string> {
  const spaced = text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ");
  return new Set(spaced.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 2));
}

function withoutTrailingDigits(text: string): string {
  let end = text.length;
  while (end > 0 && /\d/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** The words that name a scheme in prose: its id without digits, its id and the first word of its label. */
function schemeWords(finding: SchemeFinding): string[] {
  const first = (finding.label.split(/[\s(]/)[0] ?? "").replace(/[^A-Za-z]/g, "");
  return [withoutTrailingDigits(finding.scheme), first].map((w) => w.toLowerCase()).filter((w) => w.length >= 2);
}

function describeWrongChecksum(fact: LiteralFact, finding: SchemeFinding, claimsValid: boolean): string {
  const fix = finding.corrected === null ? "no correct check character exists for this body" : `the correct form is ${JSON.stringify(finding.corrected)}`;
  const base = `Suggested case ${fact.caseNumber}: ${fact.field} string ${JSON.stringify(fact.literal)} fails the ${finding.label} check (${fix}).`;
  const claim = claimsValid
    ? " The rationale presents it as having a valid check digit, which is wrong."
    : " If the case is meant to isolate anything other than a checksum failure, this string does not isolate it.";
  return `${base}${claim}`;
}

/**
 * A wrong checksum matters when the string fits a scheme the case, the behavior at risk or the class is about
 * (named in their words). Returns one warning per such string and scheme.
 */
export function wrongChecksumWarnings(brief: TestBrief, cluster: Cluster, facts: readonly LiteralFact[]): string[] {
  const warnings: string[] = [];
  const context = `${brief.behaviorAtRisk} ${cluster.className} ${cluster.method}`;
  for (const fact of facts) {
    const suggested = brief.suggestedCases[fact.caseNumber - 1];
    if (suggested === undefined) continue;
    const words = wordsOf(`${context} ${suggested.input} ${suggested.expected} ${suggested.rationale}`);
    for (const finding of fact.explanation.findings) {
      if (finding.valid || !schemeWords(finding).some((w) => words.has(w))) continue;
      const claimsValid = CLAIMS_VALID_CHECK.test(suggested.rationale);
      if (!claimsValid && INTENDS_BAD_CHECK.test(suggested.rationale)) continue;
      warnings.push(describeWrongChecksum(fact, finding, claimsValid));
    }
  }
  return warnings;
}

/** Re-checks a parsed brief: verified quotes only, and no write without a documented contract. */
export function checkBrief(brief: TestBrief, docs: readonly SourceDoc[]): Checked {
  const warnings: string[] = [];
  const { kept, kinds, dropped } = verifyContract(brief, docs, warnings);
  if (brief.decision === "defer") return { brief: { ...brief, contract: kept }, warnings, dropped };
  if (!kinds.some((k) => CONTRACT_KINDS.includes(k))) {
    warnings.push("Decision changed to defer: no verified quote from documentation, a specification or an established test.");
    return { brief: deferral(brief, kept, "No documented contract with a verified quote supports a test."), warnings, dropped };
  }
  if (brief.mutationAssessments.every((a) => a.assessment === "likely_equivalent")) {
    warnings.push("Decision changed to defer: every mutation was assessed as likely equivalent.");
    return { brief: deferral(brief, kept, "Every mutation in the cluster is likely equivalent to the original."), warnings, dropped };
  }
  return { brief: { ...brief, contract: kept }, warnings, dropped };
}

// ---------------------------------------------------------------------------------------------
// Reading an answer, the correction turn
// ---------------------------------------------------------------------------------------------

/** A brief the program checked, with what it changed or noticed. */
export interface TriagerAnswer {
  readonly brief: TestBrief;
  /** What the program changed or noticed after the model answered, wrong checksums included. */
  readonly warnings: string[];
  readonly literalFacts: LiteralFact[];
  /** The subset of `warnings` the Writer must see. */
  readonly writerWarnings: string[];
}

export type AnswerReading =
  | {
      readonly kind: "brief";
      readonly answer: TriagerAnswer;
      /** Problems a correction turn should fix: dropped quotes of a brief to write, and wrong check digits. */
      readonly problems: string[];
    }
  | { readonly kind: "invalid"; readonly problems: string[] };

/** Resolves what the model wrote as `key` (its label, any case, or the display id) to the mutation key. */
function keyResolver(cluster: Cluster): (written: string) => string {
  const byName = new Map<string, string>();
  const ambiguous = new Set<string>();
  const add = (name: string, key: string): void => {
    const lower = name.toLowerCase();
    if (byName.has(lower) && byName.get(lower) !== key) ambiguous.add(lower);
    byName.set(lower, key);
  };
  cluster.mutations.forEach((m, index) => {
    add(mutationLabel(index), m.key);
    add(m.displayId, m.key);
    add(m.key, m.key);
  });
  return (written) => {
    const lower = written.trim().toLowerCase();
    return ambiguous.has(lower) ? written : (byName.get(lower) ?? written);
  };
}

/** The answer with every assessment's label replaced by the mutation key. Anything else is left alone. */
function withKeysOfLabels(raw: unknown, cluster: Cluster): unknown {
  if (!isRecord(raw)) return raw;
  const assessments = raw["mutationAssessments"];
  if (!Array.isArray(assessments)) return raw;
  const keyOf = keyResolver(cluster);
  const mapped = (assessments as unknown[]).map((a) => (isRecord(a) && typeof a["key"] === "string" ? { ...a, key: keyOf(a["key"]) } : a));
  return { ...raw, mutationAssessments: mapped };
}

const INVALID_JSON_PROBLEM = "The answer is not valid JSON. Answer with the one JSON object of the required schema and nothing else.";

/**
 * Reads and checks the model's answer. `labelled` is true when the model assessed the mutations under the labels
 * M1..Mn, which are mapped back to the mutation keys here, in program code.
 */
export function readTriagerAnswer(content: string, cluster: Cluster, docs: readonly SourceDoc[], labelled: boolean): AnswerReading {
  let raw: unknown;
  try {
    raw = parseJsonAnswer(content);
  } catch {
    return { kind: "invalid", problems: [INVALID_JSON_PROBLEM] };
  }
  const parsed = parseTestBrief(labelled ? withKeysOfLabels(raw, cluster) : raw, cluster);
  if (!parsed.ok) {
    const labels = cluster.mutations.map((_m, index) => mutationLabel(index)).join(", ");
    const hint = labelled ? ` Assess every mutation once, using only the labels ${labels} as key.` : "";
    return { kind: "invalid", problems: [`The brief is invalid: ${parsed.error}.${hint}`] };
  }
  const checked = checkBrief(parsed.value, docs);
  const literalFacts = literalFactsOf(checked.brief);
  // Only a brief to write reaches the Writer; a deferral's cases are not acted on.
  const writerWarnings = checked.brief.decision === "write" ? wrongChecksumWarnings(checked.brief, cluster, literalFacts) : [];
  const dropped = parsed.value.decision === "write" ? checked.dropped : [];
  return {
    kind: "brief",
    answer: { brief: checked.brief, warnings: [...checked.warnings, ...writerWarnings], literalFacts, writerWarnings },
    problems: [...dropped, ...writerWarnings],
  };
}

const MAX_PREVIOUS_ANSWER_CHARS = 20_000;

/** The message of the correction turn: the original message, the model's answer and the precise problems. */
export function renderCorrectionInput(prompt: string, answer: string, problems: readonly string[]): string {
  return [
    prompt,
    "",
    "=== YOUR PREVIOUS ANSWER ===",
    answer.length <= MAX_PREVIOUS_ANSWER_CHARS ? answer : `${answer.slice(0, MAX_PREVIOUS_ANSWER_CHARS)} [cut]`,
    "",
    "=== PROBLEMS THE PROGRAM FOUND IN IT ===",
    ...problems.map((p) => `- ${p}`),
    "",
    "This is your one correction turn and you have no tools in it. Answer again with the complete corrected brief as one JSON object in the same schema. Fix exactly these problems and keep what was right.",
  ].join("\n");
}

/** The model's call failed in a way that belongs to the agent (provider error, no answer), not to the machine. */
export class TriagerCallError extends Error {
  override readonly name = "TriagerCallError";
}

/** The key of the answer a provider wrapper returns in place of a call that failed. */
export const AGENT_FAILURE_KEY = "agent_failure";

export function agentFailureAnswer(message: string): string {
  return JSON.stringify({ [AGENT_FAILURE_KEY]: message });
}

/** The message of a failed call, when `content` is the answer {@link agentFailureAnswer} made. */
export function readAgentFailure(content: unknown): string | null {
  if (typeof content !== "string" || !content.includes(AGENT_FAILURE_KEY)) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    const message = isRecord(parsed) ? parsed[AGENT_FAILURE_KEY] : undefined;
    return typeof message === "string" ? message : null;
  } catch {
    return null;
  }
}

export interface SettleInput {
  /** The first answer's text (or whatever the agent step returned). */
  readonly content: unknown;
  /** The message the first call got. */
  readonly prompt: string;
  readonly cluster: Cluster;
  readonly docs: readonly SourceDoc[];
  /** True when the model assessed the mutations under labels. */
  readonly labelled: boolean;
  /** Makes the one correction call and returns its answer text; throws TriagerCallError for a failure of the agent. */
  readonly correct: (input: string) => Promise<string>;
  /** Called with the problems before the correction call is made. */
  readonly onCorrection?: (problems: readonly string[]) => void;
}

export type Settled =
  | { readonly kind: "accepted"; readonly answer: TriagerAnswer; readonly corrected: boolean }
  | { readonly kind: "failed"; readonly reasons: string[] };

async function correctedReading(input: SettleInput, content: string, problems: readonly string[]): Promise<AnswerReading | string> {
  input.onCorrection?.(problems);
  try {
    const second = await input.correct(renderCorrectionInput(input.prompt, content, problems));
    return readTriagerAnswer(second, input.cluster, input.docs, input.labelled);
  } catch (error) {
    if (error instanceof TriagerCallError) return error.message;
    throw error;
  }
}

/**
 * Validates the first answer; when it is invalid, a quote is not found or a suggested literal has a wrong check
 * digit, makes ONE correction turn. A valid first brief is kept when the correction fails or is itself invalid; an
 * invalid first answer that stays invalid is a failure of the agent.
 */
export async function settleTriage(input: SettleInput): Promise<Settled> {
  const failure = readAgentFailure(input.content);
  if (failure !== null) return { kind: "failed", reasons: [`The Triager's call failed: ${failure}`] };
  const text = typeof input.content === "string" ? input.content : "";
  const first: AnswerReading =
    typeof input.content === "string" && text.trim() !== ""
      ? readTriagerAnswer(text, input.cluster, input.docs, input.labelled)
      : { kind: "invalid", problems: ["The Triager returned no answer text."] };
  if (first.kind === "brief" && first.problems.length === 0) return { kind: "accepted", answer: first.answer, corrected: false };
  const second = await correctedReading(input, text, first.problems);
  if (typeof second !== "string" && second.kind === "brief") return { kind: "accepted", answer: second.answer, corrected: true };
  if (first.kind === "brief") return { kind: "accepted", answer: first.answer, corrected: false };
  const why = typeof second === "string" ? `the correction call failed (${second})` : `the corrected answer is invalid too (${second.problems.join(" ")})`;
  return { kind: "failed", reasons: [`The Triager's answer was invalid and ${why}.`, ...first.problems] };
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

function describeRunFailure(error: unknown): string {
  return error instanceof AgentRunError ? `${error.reason}: ${error.message}` : String(error);
}

/**
 * Runs the Triager on one cluster: the first call, then at most one correction call. Throws TriagerError when the
 * agent fails (a failed call, or an answer that stays invalid).
 */
export async function runTriager(run: TriagerRun): Promise<TriageResult> {
  if (run.provider.id !== run.model) {
    throw new TriagerError(`The provider serves ${run.provider.id} but the Triager model is ${run.model}.`);
  }
  const prompt = run.withTools ? renderTriagerInput(run.cluster, run.methodSource) : renderTriagerPacket(run);
  let modelCalls = 0;
  const served = new Set<string>();
  const call = async (input: string, tools: ToolDefinition[]): Promise<string> => {
    const spec = tools.length > 0 ? triagerSpec(run.model, true) : correctionSpec(run.model, run.withTools);
    const answer = await runAgentOnce({ provider: run.provider, spec, tools, input, item: run.item });
    modelCalls += answer.modelCalls;
    for (const m of answer.servedModels) served.add(m);
    return answer.content;
  };
  let first: string;
  try {
    first = await call(prompt, run.withTools ? buildTriagerTools(run.docs) : []);
  } catch (error) {
    throw new TriagerError(`The Triager run failed (${describeRunFailure(error)}).`, { cause: error });
  }
  const settled = await settleTriage({
    content: first,
    prompt,
    cluster: run.cluster,
    docs: run.docs,
    labelled: !run.withTools,
    correct: async (input) => {
      try {
        return await call(input, []);
      } catch (error) {
        throw new TriagerCallError(describeRunFailure(error), { cause: error });
      }
    },
  });
  if (settled.kind === "failed") throw new TriagerError(settled.reasons.join(" "));
  return {
    brief: settled.answer.brief,
    warnings: settled.answer.warnings,
    literalFacts: settled.answer.literalFacts,
    writerWarnings: settled.answer.writerWarnings,
    corrected: settled.corrected,
    modelCalls,
    servedModels: [...served].sort(compareCodeUnits),
  };
}
