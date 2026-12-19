/**
 * An Omega ModelProvider over the local Claude CLI (`claude -p`). The CLI keeps its own login; this module
 * never reads or prints credentials. Tool use goes through a strict JSON protocol: every reply is validated
 * against a schema that allows either `{"tool_call": {name, arguments}}` or `{"final": <agent answer>}`.
 *
 * Every call that reaches the CLI emits exactly one CostRecord through `onCost`, success or not.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "@future-agi/omega-core";
import { compareCodeUnits } from "../compare.js";
import { AGENTS, type Agent, type CallOutcome, type CostRecord } from "../contracts.js";
import { redactSecrets } from "../env.js";
import { isRecord } from "../json.js";

/** Names the Claude CLI executable (an absolute path to an existing file). */
export const CLAUDE_VARIABLE = "GRAVEYARD_CLAUDE";

const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_CHARS = 2000;
/** Windows refuses command lines over 32767 characters; stay well under. */
const MAX_ARGV_CHARS = 28_000;
const DEFAULT_TIMEOUT_MS = 600_000;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;

/**
 * Turns the CLI needs to deliver an answer through `--json-schema` with no tools: the model's one structured-output
 * call, and the CLI's closing turn. A call with more turns means the model first tried a native tool the CLI does not
 * have ("No such tool available"), which is logged as a warning.
 */
export const EXPECTED_CLI_TURNS = 2;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type ClaudeCliErrorKind = "executable" | "spawn" | "exit" | "timeout" | "is_error" | "invalid_json" | "schema" | "input";

/** Kinds of failure that belong to the agent's call itself, not to the machine or the configuration. */
const AGENT_FAILURE_KINDS: ReadonlySet<ClaudeCliErrorKind> = new Set<ClaudeCliErrorKind>(["exit", "timeout", "is_error", "invalid_json", "schema"]);

/** Any failure of a Claude CLI call. `outcome` is what the CostRecord of the call carries. */
export class ClaudeCliError extends Error {
  override readonly name: string = "ClaudeCliError";
  constructor(
    message: string,
    readonly kind: ClaudeCliErrorKind,
    readonly outcome: CallOutcome = "error",
  ) {
    super(message);
  }
}

/** True for a CLI failure that is the agent's own (a timeout, an error result, an unusable answer), not a setup problem. */
export function isAgentCallFailure(error: unknown): boolean {
  return error instanceof ClaudeCliError && AGENT_FAILURE_KINDS.has(error.kind);
}

/** The CLI did not finish within the timeout and was stopped. */
export class ClaudeCliTimeoutError extends ClaudeCliError {
  override readonly name = "ClaudeCliTimeoutError";
  constructor(timeoutMs: number) {
    super(`The Claude CLI did not finish within ${timeoutMs} ms.`, "timeout", "timeout");
  }
}

/** The CLI answered, but not with the JSON the protocol requires. */
export class ClaudeCliSchemaError extends ClaudeCliError {
  override readonly name = "ClaudeCliSchemaError";
  constructor(message: string, kind: "schema" | "invalid_json" = "schema") {
    super(message, kind, "invalid_output");
  }
}

/** The CLI reported `is_error` (for example the per-call budget ran out). */
export class ClaudeCliResultError extends ClaudeCliError {
  override readonly name = "ClaudeCliResultError";
  constructor(
    message: string,
    readonly subtype: string,
  ) {
    super(message, "is_error", "error");
  }
}

// ---------------------------------------------------------------------------------------------
// Executable lookup (never through PATH)
// ---------------------------------------------------------------------------------------------

export interface ClaudeLookup {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly exists?: (path: string) => boolean;
}

/**
 * Absolute path of the Claude CLI. GRAVEYARD_CLAUDE wins when set (absolute, must exist); otherwise the
 * first existing fixed location is used (on Windows `%USERPROFILE%\.local\bin\claude.exe`).
 */
export function claudeExecutable(lookup: ClaudeLookup = {}): string {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const exists = lookup.exists ?? existsSync;
  const configured = env[CLAUDE_VARIABLE];
  if (configured !== undefined && configured !== "") {
    if (!isAbsolute(configured)) throw new ClaudeCliError(`${CLAUDE_VARIABLE} must be an absolute path.`, "executable");
    if (!exists(configured)) throw new ClaudeCliError(`${CLAUDE_VARIABLE} points to a file that does not exist.`, "executable");
    return configured;
  }
  const home = lookup.home ?? (platform === "win32" ? (env["USERPROFILE"] ?? homedir()) : homedir());
  const locations =
    platform === "win32"
      ? [join(home, ".local", "bin", "claude.exe")]
      : [join(home, ".local", "bin", "claude"), "/usr/local/bin/claude", "/opt/homebrew/bin/claude", "/usr/bin/claude"];
  const found = locations.find((location) => exists(location));
  if (found === undefined) {
    throw new ClaudeCliError(
      `The Claude CLI was not found in a fixed location (${locations.join(", ")}). ` +
        `Install it there or set ${CLAUDE_VARIABLE} to its absolute path.`,
      "executable",
    );
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------------------------

export interface CliInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export interface CliOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Set when the process could not be started or its output was too large. */
  readonly failure: string | null;
}

export type CliRunner = (invocation: CliInvocation) => Promise<CliOutcome>;

/**
 * The only variables `claude -p` receives: what it needs to start and to find its own login, plus the API key when
 * one is set (it is the intended credential). Names are matched case-insensitively (Windows). Everything else, such
 * as GITHUB_TOKEN, SONAR_TOKEN or ANTHROPIC_BASE_URL, is left out.
 */
const CLI_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "COMSPEC",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
]);

/** A copy of `source` holding only the allowlisted variables that are set and not empty. */
export function cliEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== "" && CLI_ENV_ALLOWLIST.has(key.toUpperCase())) copy[key] = value;
  }
  return copy;
}

/** Runs the executable with an argv array (no shell), the prompt on stdin, and a hard timeout. */
export const spawnRunner: CliRunner = (invocation) =>
  new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let timedOut = false;
    let failure: string | null = null;
    const child = spawn(invocation.executable, [...invocation.args], {
      env: invocation.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, invocation.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        failure = "The Claude CLI produced more output than allowed.";
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64) stderr.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, failure: redactSecrets(error.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        failure,
      });
    });
    child.stdin.end(invocation.stdin, "utf8");
  });

// ---------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------

export interface ClaudeCliProviderOptions {
  /** Model passed to the CLI; also the provider id, so an agent's `model` selects this provider. */
  readonly model: string;
  /** JSON schema of the agent's final answer, by agent id. A call for another agent is refused. */
  readonly finalSchemas: Readonly<Record<string, JsonObject>>;
  /** Hard per-call budget passed as --max-budget-usd, and the amount `reserve` is asked for. */
  readonly maxBudgetUsd: number;
  /** A different per-call budget for some agents; the others use `maxBudgetUsd`. */
  readonly agentBudgetsUsd?: Readonly<Partial<Record<Agent, number>>>;
  readonly timeoutMs?: number;
  /** Item (work item id) used when the run's metadata names none. */
  readonly item?: string;
  /** Called once per call that reached the CLI, whatever its outcome. */
  readonly onCost: (record: CostRecord) => void;
  /** Called before the CLI starts; throw to refuse the call (for example CostLedger.reserve). */
  readonly reserve?: (callId: string, worstCaseUsd: number) => void;
  readonly runner?: CliRunner;
  readonly executable?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly newCallId?: () => string;
}

/** The hard budget of one call of `agent`. */
export function callBudgetUsd(options: Pick<ClaudeCliProviderOptions, "maxBudgetUsd" | "agentBudgetsUsd">, agent: Agent): number {
  return options.agentBudgetsUsd?.[agent] ?? options.maxBudgetUsd;
}

interface Prepared {
  readonly agent: Agent;
  readonly budgetUsd: number;
  readonly item: string;
  readonly toolNames: readonly string[];
  readonly args: readonly string[];
  readonly stdin: string;
}

export interface CliResult {
  readonly isError: boolean;
  readonly subtype: string;
  readonly costUsd: number | null;
  /** The CLI's own count of turns (`num_turns`) in this call. */
  readonly numTurns: number | null;
  readonly structured: unknown;
  readonly resultText: string | null;
  readonly sessionId: string | null;
  readonly modelUsage: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export type Decision =
  | { readonly kind: "tool"; readonly name: string; readonly arguments: JsonObject }
  | { readonly kind: "final"; readonly value: JsonValue };

function textOf(message: Message): string {
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new ClaudeCliError("A message has content that is neither text nor parts.", "input");
  return content
    .map((part: unknown) => {
      if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") return part["text"];
      throw new ClaudeCliError("The Claude CLI provider accepts text content only.", "input");
    })
    .join("");
}

function renderMessage(message: Message): string {
  if (message.role === "assistant") {
    const calls = (message.toolCalls ?? []).map(
      (c) => `tool_call ${c.id}: ${JSON.stringify({ name: c.name, arguments: c.arguments })}`,
    );
    return ["[assistant]", textOf(message), ...calls].filter((line) => line !== "").join("\n");
  }
  if (message.role === "tool") {
    return `[tool result ${message.toolCallId ?? message.name ?? ""}]\n${textOf(message)}`;
  }
  return `[user]\n${textOf(message)}`;
}

function placeholderFor(schema: unknown): JsonValue {
  const type = isRecord(schema) ? schema["type"] : undefined;
  if (type === "integer" || type === "number") return 1;
  if (type === "boolean") return true;
  if (type === "array") return ["<text>"];
  return "<text>";
}

/** A sample `arguments` object built from the schema: the required properties, or the first one when none is required. */
function exampleArguments(schema: JsonObject): JsonObject {
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const required = Array.isArray(schema["required"]) ? schema["required"].filter((k): k is string => typeof k === "string") : [];
  const names = required.length > 0 ? required : Object.keys(properties).slice(0, 1);
  const example: Record<string, JsonValue> = {};
  for (const name of names) example[name] = placeholderFor(properties[name]);
  return example;
}

function describeTool(tool: { name: string; description: string; inputSchema: JsonObject }): string {
  const call = { tool_call: { name: tool.name, arguments: exampleArguments(tool.inputSchema) } };
  return [
    `- ${tool.name}: ${tool.description}`,
    `  arguments schema: ${JSON.stringify(tool.inputSchema)}`,
    `  example call: ${JSON.stringify(call)}`,
  ].join("\n");
}

function protocolText(tools: readonly { name: string; description: string; inputSchema: JsonObject }[]): string {
  return [
    "Tool protocol. Reply with exactly one JSON object and nothing else:",
    '- {"tool_call": {"name": <tool name>, "arguments": {...}}} to call ONE tool; its result is returned to you next;',
    '- {"final": <your final answer, in the format your instructions require>} once you can answer.',
    "Every tool listed below is available in every turn until you give your final answer. Never write that a tool was unavailable, " +
      "and never present work as done by a tool you did not call: when you need a tool, call it.",
    'A failed call comes back as {"ok":false,"error":...} with the correct usage: read it, fix the arguments and call again.',
    "Available tools:",
    ...tools.map(describeTool),
  ].join("\n");
}

const NO_TOOLS_TEXT =
  'You have no tools of any kind: no file access, no search, no shell. Do not try to call one; everything you need is in the message. Reply with the one JSON object of the required schema, {"final": <your answer>}, in a single turn.';

function protocolSchema(toolNames: readonly string[], finalSchema: JsonObject): JsonObject {
  if (toolNames.length === 0) {
    return { type: "object", properties: { final: finalSchema }, required: ["final"], additionalProperties: false };
  }
  return {
    type: "object",
    properties: {
      tool_call: {
        type: "object",
        properties: { name: { type: "string", enum: [...toolNames] }, arguments: { type: "object" } },
        required: ["name", "arguments"],
        additionalProperties: false,
      },
      final: finalSchema,
    },
    additionalProperties: false,
  };
}

function asAgent(id: string): Agent {
  if (!(AGENTS as readonly string[]).includes(id)) {
    throw new ClaudeCliError(`Agent id ${JSON.stringify(id)} is not one of ${AGENTS.join(", ")}.`, "input");
  }
  return id as Agent;
}

function itemOf(request: ModelRequest, fallback: string | undefined): string {
  const fromRun = request.metadata?.["item"];
  const item = typeof fromRun === "string" && fromRun !== "" ? fromRun : fallback;
  if (item === undefined || item === "") {
    throw new ClaudeCliError("No work item is named: set run metadata `item` or the provider's `item` option.", "input");
  }
  return item;
}

function prepare(request: ModelRequest, options: ClaudeCliProviderOptions): Prepared {
  const agent = asAgent(request.agent.id);
  const budgetUsd = callBudgetUsd(options, agent);
  const finalSchema = options.finalSchemas[request.agent.id];
  if (finalSchema === undefined) {
    throw new ClaudeCliError(`No final-answer schema is configured for agent ${request.agent.id}.`, "input");
  }
  const offered = request.toolChoice === "none" ? [] : request.tools;
  const toolNames = offered.map((t) => t.name);
  const system = request.messages.filter((m) => m.role === "system" || m.role === "developer").map(textOf);
  system.push(offered.length > 0 ? protocolText(offered) : NO_TOOLS_TEXT);
  const conversation = request.messages.filter((m) => m.role !== "system" && m.role !== "developer").map(renderMessage);
  conversation.push("Reply now with the JSON object required by the protocol.");
  const args = [
    "-p",
    "--output-format",
    "json",
    "--model",
    options.model,
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt",
    system.join("\n\n"),
    "--json-schema",
    JSON.stringify(protocolSchema(toolNames, finalSchema)),
    "--max-budget-usd",
    String(budgetUsd),
  ];
  const length = args.reduce((total, a) => total + a.length + 1, 0);
  if (length > MAX_ARGV_CHARS) {
    throw new ClaudeCliError(`The Claude CLI command line would be ${length} characters; the system prompt is too long.`, "input");
  }
  return { agent, budgetUsd, item: itemOf(request, options.item), toolNames, args, stdin: conversation.join("\n\n") };
}

function numberOr(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readModelUsage(value: unknown): CliResult["modelUsage"] {
  if (!isRecord(value)) return {};
  const out: Record<string, Record<string, number>> = {};
  for (const [model, usage] of Object.entries(value)) {
    if (!isRecord(usage)) continue;
    const numbers: Record<string, number> = {};
    for (const [key, v] of Object.entries(usage)) {
      if (typeof v === "number" && Number.isFinite(v)) numbers[key] = v;
    }
    out[model] = numbers;
  }
  return out;
}

function pickResultObject(parsed: unknown): Record<string, unknown> {
  if (isRecord(parsed)) return parsed;
  if (Array.isArray(parsed)) {
    const result = parsed.find((e: unknown) => isRecord(e) && e["type"] === "result");
    if (isRecord(result)) return result;
  }
  throw new ClaudeCliSchemaError("The Claude CLI output is not a JSON result object.", "invalid_json");
}

function costFrom(top: unknown, usage: CliResult["modelUsage"]): number | null {
  const direct = numberOr(top);
  if (direct !== null) return direct;
  const entries = Object.values(usage);
  if (entries.length === 0) return null;
  const costs = entries.map((u) => numberOr(u["costUSD"]));
  return costs.every((c): c is number => c !== null) ? costs.reduce((a, b) => a + b, 0) : null;
}

/** Parses the CLI's stdout into its result fields. Throws ClaudeCliSchemaError on anything malformed. */
export function parseCliOutput(stdout: string): CliResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ClaudeCliSchemaError("The Claude CLI output is not valid JSON.", "invalid_json");
  }
  const o = pickResultObject(parsed);
  if (typeof o["is_error"] !== "boolean") throw new ClaudeCliSchemaError("The Claude CLI result has no boolean is_error.");
  const modelUsage = readModelUsage(o["modelUsage"]);
  return {
    isError: o["is_error"],
    subtype: typeof o["subtype"] === "string" ? o["subtype"] : "",
    costUsd: costFrom(o["total_cost_usd"], modelUsage),
    numTurns: numberOr(o["num_turns"]),
    structured: o["structured_output"],
    resultText: typeof o["result"] === "string" ? o["result"] : null,
    sessionId: typeof o["session_id"] === "string" ? o["session_id"] : null,
    modelUsage,
  };
}

function structuredValue(cli: CliResult): unknown {
  if (cli.structured !== undefined && cli.structured !== null) return cli.structured;
  if (cli.resultText === null) throw new ClaudeCliSchemaError("The Claude CLI result has no structured_output.");
  try {
    return JSON.parse(cli.resultText);
  } catch {
    throw new ClaudeCliSchemaError("The Claude CLI result has neither structured_output nor JSON text.");
  }
}

function decideToolCall(call: unknown, toolNames: readonly string[]): Decision {
  if (!isRecord(call)) throw new ClaudeCliSchemaError("tool_call must be an object.");
  const keys = Object.keys(call).sort(compareCodeUnits);
  if (keys.length !== 2 || keys[0] !== "arguments" || keys[1] !== "name") {
    throw new ClaudeCliSchemaError("tool_call must have exactly name and arguments.");
  }
  const name = call["name"];
  const args = call["arguments"];
  if (typeof name !== "string" || !toolNames.includes(name)) {
    throw new ClaudeCliSchemaError(`tool_call names a tool that was not offered: ${JSON.stringify(name)}.`);
  }
  if (!isRecord(args)) throw new ClaudeCliSchemaError("tool_call arguments must be an object.");
  return { kind: "tool", name, arguments: args as JsonObject };
}

/** Applies the protocol to a structured value: exactly one of tool_call or final. */
export function interpretStructured(value: unknown, toolNames: readonly string[]): Decision {
  if (!isRecord(value)) throw new ClaudeCliSchemaError("The structured output is not an object.");
  const keys = Object.keys(value);
  if (keys.length !== 1) throw new ClaudeCliSchemaError("The structured output must hold exactly one of tool_call or final.");
  if (keys[0] === "tool_call") {
    if (toolNames.length === 0) throw new ClaudeCliSchemaError("A tool call was returned but no tools were offered.");
    return decideToolCall(value["tool_call"], toolNames);
  }
  const final = value["final"];
  if (keys[0] !== "final" || final === undefined || final === null) {
    throw new ClaudeCliSchemaError("The structured output must hold tool_call or a non-null final.");
  }
  return { kind: "final", value: final as JsonValue };
}

function usageOf(cli: CliResult): ModelUsage {
  const counts = sumUsage(cli.modelUsage);
  const usage: ModelUsage = {
    inputTokens: (counts.input ?? 0) + (counts.cacheRead ?? 0) + (counts.cacheWrite ?? 0),
    outputTokens: counts.output ?? 0,
    ...(counts.cacheRead === null ? {} : { cacheReadInputTokens: counts.cacheRead }),
    ...(counts.cacheWrite === null ? {} : { cacheWriteInputTokens: counts.cacheWrite }),
    ...(cli.costUsd === null ? {} : { providerReportedCost: cli.costUsd }),
  };
  return usage;
}

interface Counts {
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

function sumField(usage: CliResult["modelUsage"], field: string): number | null {
  const values = Object.values(usage).map((u) => u[field]);
  if (values.length === 0 || values.includes(undefined)) return null;
  return values.reduce<number>((a, b) => a + (b ?? 0), 0);
}

function sumUsage(usage: CliResult["modelUsage"]): Counts {
  return {
    input: sumField(usage, "inputTokens"),
    output: sumField(usage, "outputTokens"),
    cacheRead: sumField(usage, "cacheReadInputTokens"),
    cacheWrite: sumField(usage, "cacheCreationInputTokens"),
  };
}

function responseOf(decision: Decision, cli: CliResult, callId: string): ModelResponse {
  const usage = usageOf(cli);
  const metadata: JsonObject = {
    servedModels: Object.keys(cli.modelUsage).sort(compareCodeUnits),
    callId,
    ...(cli.numTurns === null ? {} : { numTurns: cli.numTurns, nativeToolAttempt: cli.numTurns > EXPECTED_CLI_TURNS }),
  };
  if (decision.kind === "tool") {
    return {
      content: "",
      toolCalls: [{ id: `call_${callId}`, name: decision.name, arguments: decision.arguments }],
      usage,
      metadata,
    };
  }
  const content = typeof decision.value === "string" ? decision.value : JSON.stringify(decision.value);
  return { content, usage, metadata };
}

function failureOf(run: CliOutcome, timeoutMs: number): ClaudeCliError | null {
  if (run.timedOut) return new ClaudeCliTimeoutError(timeoutMs);
  if (run.failure !== null) return new ClaudeCliError(`The Claude CLI could not run: ${run.failure}`, "spawn");
  return null;
}

function exitError(run: CliOutcome): ClaudeCliError {
  const detail = redactSecrets(run.stderr.trim()).slice(0, MAX_STDERR_CHARS);
  return new ClaudeCliError(`The Claude CLI exited with code ${String(run.exitCode)}: ${detail}`, "exit");
}

/** Builds a provider that serves `options.model` through the Claude CLI. */
export function createClaudeCliProvider(options: ClaudeCliProviderOptions): ModelProvider {
  if (!MODEL_NAME.test(options.model)) throw new ClaudeCliError(`Invalid model name ${JSON.stringify(options.model)}.`, "input");
  const budgets = [options.maxBudgetUsd, ...Object.values(options.agentBudgetsUsd ?? {})];
  if (budgets.some((b) => !Number.isFinite(b) || b <= 0)) {
    throw new ClaudeCliError("maxBudgetUsd must be a positive number.", "input");
  }
  const runner = options.runner ?? spawnRunner;
  const clock = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function invoke(prepared: Prepared, callId: string, seen: { cli: CliResult | null }): Promise<ModelResponse> {
    const run = await runner({
      executable: options.executable ?? claudeExecutable(),
      args: prepared.args,
      stdin: prepared.stdin,
      timeoutMs,
      env: cliEnvironment(options.env ?? process.env),
    });
    const failed = failureOf(run, timeoutMs);
    if (failed !== null) throw failed;
    try {
      seen.cli = parseCliOutput(run.stdout);
    } catch (error) {
      if (run.exitCode !== 0 && run.exitCode !== null) throw exitError(run);
      throw error;
    }
    return finishCall(seen.cli, prepared, callId);
  }

  return {
    id: options.model,
    supports: ["text"],
    billing: "paid",
    billingSource: "caller",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prepared = prepare(request, options);
      const callId = (options.newCallId ?? randomUUID)();
      options.reserve?.(callId, prepared.budgetUsd);
      const startedAt = new Date(clock()).toISOString();
      let outcome: CallOutcome = "error";
      const seen: { cli: CliResult | null } = { cli: null };
      try {
        const response = await invoke(prepared, callId, seen);
        outcome = "ok";
        return response;
      } catch (error) {
        if (error instanceof ClaudeCliError) outcome = error.outcome;
        throw error;
      } finally {
        const finishedAt = new Date(clock()).toISOString();
        options.onCost(costRecord({ callId, prepared, options, cli: seen.cli, outcome, startedAt, finishedAt }));
      }
    },
  };
}

function finishCall(cli: CliResult, prepared: Prepared, callId: string): ModelResponse {
  if (cli.isError) {
    const detail = redactSecrets(cli.resultText ?? "").slice(0, MAX_STDERR_CHARS);
    throw new ClaudeCliResultError(`The Claude CLI reported an error (${cli.subtype || "unknown"}): ${detail}`, cli.subtype);
  }
  return responseOf(interpretStructured(structuredValue(cli), prepared.toolNames), cli, callId);
}

interface RecordInput {
  readonly callId: string;
  readonly prepared: Prepared;
  readonly options: ClaudeCliProviderOptions;
  readonly cli: CliResult | null;
  readonly outcome: CallOutcome;
  readonly startedAt: string;
  readonly finishedAt: string;
}

function costRecord(input: RecordInput): CostRecord {
  const { cli } = input;
  const counts = cli === null ? null : sumUsage(cli.modelUsage);
  const costUsd = cli?.costUsd ?? null;
  return {
    callId: input.callId,
    agent: input.prepared.agent,
    item: input.prepared.item,
    provider: "claude-cli",
    configuredModel: input.options.model,
    servedModels: cli === null ? [] : Object.keys(cli.modelUsage).sort(compareCodeUnits),
    sessionId: cli?.sessionId ?? null,
    inputTokens: counts?.input ?? null,
    outputTokens: counts?.output ?? null,
    cacheReadTokens: counts?.cacheRead ?? null,
    cacheWriteTokens: counts?.cacheWrite ?? null,
    costUsd,
    costSource: costUsd === null ? "unknown" : "provider_reported",
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    outcome: input.outcome,
  };
}
