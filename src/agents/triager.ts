/**
 * The Triager: an Omega agent that studies one cluster of surviving mutations and returns a TestBrief.
 * It investigates through read-only tools (it cannot change anything), takes at most eight model turns,
 * and its brief is re-checked by program: every contract quote must exist in the pinned sources, and a
 * brief to write a test needs at least one verified quote from documentation, a specification or an
 * established test. Otherwise the brief becomes a recorded deferral.
 */
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ToolDefinition } from "@future-agi/omega-core";
import { compareCodeUnits } from "../compare.js";
import { parseTestBrief, type Cluster, type Quote, type SourceDoc, type SourceKind, type TestBrief } from "../contracts.js";
import { explainLiteral, type LiteralExplanation, type SchemeFinding } from "../oracle/check-digits.js";
import { verifyQuote } from "../sources/quote.js";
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

/** The Triager as an Omega agent spec, usable in `agentStep`. Its tools are built by {@link buildTriagerTools}. */
export function triagerSpec(model: string): AgentSpec {
  return {
    id: TRIAGER_AGENT_ID,
    name: "Triager",
    instructions: TRIAGER_INSTRUCTIONS,
    model,
    tools: [...TRIAGER_TOOL_NAMES],
  };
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

interface Checked {
  readonly brief: TestBrief;
  readonly warnings: string[];
}

function verifyContract(brief: TestBrief, docs: readonly SourceDoc[], warnings: string[]): { kept: Quote[]; kinds: SourceKind[] } {
  const kept: Quote[] = [];
  const kinds: SourceKind[] = [];
  for (const quote of brief.contract) {
    const doc = docs.find((d) => d.id === quote.sourceId);
    if (doc === undefined) {
      warnings.push(`Dropped a quote citing unknown source ${JSON.stringify(quote.sourceId)}.`);
    } else if (verifyQuote(doc, quote.quote) === null) {
      warnings.push(`Dropped a quote that was not found in ${doc.id}.`);
    } else {
      kept.push(quote);
      kinds.push(doc.kind);
    }
  }
  return { kept, kinds };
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
  const { kept, kinds } = verifyContract(brief, docs, warnings);
  if (brief.decision === "defer") return { brief: { ...brief, contract: kept }, warnings };
  if (!kinds.some((k) => CONTRACT_KINDS.includes(k))) {
    warnings.push("Decision changed to defer: no verified quote from documentation, a specification or an established test.");
    return { brief: deferral(brief, kept, "No documented contract with a verified quote supports a test."), warnings };
  }
  if (brief.mutationAssessments.every((a) => a.assessment === "likely_equivalent")) {
    warnings.push("Decision changed to defer: every mutation was assessed as likely equivalent.");
    return { brief: deferral(brief, kept, "Every mutation in the cluster is likely equivalent to the original."), warnings };
  }
  return { brief: { ...brief, contract: kept }, warnings };
}

/** Runs the Triager on one cluster. Throws TriagerError when it fails or answers with an invalid brief. */
export async function runTriager(run: TriagerRun): Promise<TriageResult> {
  if (run.provider.id !== run.model) {
    throw new TriagerError(`The provider serves ${run.provider.id} but the Triager model is ${run.model}.`);
  }
  let answer;
  try {
    answer = await runAgentOnce({
      provider: run.provider,
      spec: triagerSpec(run.model),
      tools: buildTriagerTools(run.docs),
      input: renderTriagerInput(run.cluster, run.methodSource),
      item: run.item,
    });
  } catch (error) {
    const reason = error instanceof AgentRunError ? `${error.reason}: ${error.message}` : String(error);
    throw new TriagerError(`The Triager run failed (${reason}).`, { cause: error });
  }
  let parsed;
  try {
    parsed = parseTestBrief(parseJsonAnswer(answer.content), run.cluster);
  } catch (error) {
    throw new TriagerError("The Triager's answer is not JSON.", { cause: error });
  }
  if (!parsed.ok) throw new TriagerError(`The Triager's brief is invalid: ${parsed.error}`);
  const checked = checkBrief(parsed.value, run.docs);
  const literalFacts = literalFactsOf(checked.brief);
  // Only a brief to write reaches the Writer; a deferral's cases are not acted on.
  const writerWarnings = checked.brief.decision === "write" ? wrongChecksumWarnings(checked.brief, run.cluster, literalFacts) : [];
  return {
    brief: checked.brief,
    warnings: [...checked.warnings, ...writerWarnings],
    literalFacts,
    writerWarnings,
    modelCalls: answer.modelCalls,
    servedModels: answer.servedModels,
  };
}
