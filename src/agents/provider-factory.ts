/**
 * Chooses the model provider for an agent. The default is the local Claude CLI. Omega's own
 * AnthropicMessagesProvider is used only when GRAVEYARD_MODEL_PROVIDER is explicitly set to "anthropic-api"
 * (a server with ANTHROPIC_API_KEY); the key is handed to the provider as a resolver and never printed.
 *
 * The API route has no price table here, so its calls are recorded with unknown cost: the ledger then keeps
 * the full reservation counted as spent.
 */
import { randomUUID } from "node:crypto";
import { AnthropicMessagesProvider, type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse } from "@future-agi/omega-core";
import { AGENTS, type Agent, type CallOutcome, type CostRecord } from "../contracts.js";
import { isRecord } from "../json.js";
import { callBudgetUsd, ClaudeCliError, createClaudeCliProvider, type CliRunner } from "./claude-cli-provider.js";

export const PROVIDER_VARIABLE = "GRAVEYARD_MODEL_PROVIDER";
export const API_KEY_VARIABLE = "ANTHROPIC_API_KEY";

export type ProviderKind = "claude-cli" | "anthropic-api";

export interface AgentProviderOptions {
  /** Model for the agent; also the provider id. */
  readonly model: string;
  /** JSON schema of each agent's final answer, by agent id (used by the CLI route). */
  readonly finalSchemas: Readonly<Record<string, JsonObject>>;
  /** Worst-case cost of one call: the CLI's per-call budget and the amount reserved. */
  readonly maxBudgetUsd: number;
  /** A different worst-case cost per call for some agents. */
  readonly agentBudgetsUsd?: Readonly<Partial<Record<Agent, number>>>;
  readonly onCost: (record: CostRecord) => void;
  readonly reserve?: (callId: string, worstCaseUsd: number) => void;
  readonly item?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for the CLI route. */
  readonly runner?: CliRunner;
}

/** "claude-cli" unless the explicit setting asks for the API. Any other value is an error. */
export function selectProviderKind(env: NodeJS.ProcessEnv = process.env): ProviderKind {
  const setting = env[PROVIDER_VARIABLE];
  if (setting === undefined || setting === "" || setting === "claude-cli") return "claude-cli";
  if (setting === "anthropic-api") return "anthropic-api";
  throw new Error(`${PROVIDER_VARIABLE} must be "claude-cli" or "anthropic-api", not ${JSON.stringify(setting)}.`);
}

/**
 * Whether the route carries real tool calls. The CLI route runs with `--tools ""`: the model can only answer, and a
 * tool protocol written into the prompt makes it try its native tools first. Only the API route supports tools.
 */
export function providerSupportsTools(kind: ProviderKind): boolean {
  return kind === "anthropic-api";
}

function servedModelsOf(response: ModelResponse | null): string[] {
  const model = reportedModel(response);
  return model === null ? [] : [model];
}

function asAgent(id: string): Agent {
  if (!(AGENTS as readonly string[]).includes(id)) throw new Error(`Agent id ${JSON.stringify(id)} is not one of ${AGENTS.join(", ")}.`);
  return id as Agent;
}

/** The model the API says answered (`model` of the Messages response), never the configured one; null when it names none. */
export function reportedModel(response: ModelResponse | null): string | null {
  const raw: unknown = response?.raw;
  const model = isRecord(raw) ? raw["model"] : undefined;
  return typeof model === "string" && model.trim() !== "" ? model.trim() : null;
}

function recordFor(
  request: ModelRequest,
  options: AgentProviderOptions,
  callId: string,
  startedAt: string,
  outcome: CallOutcome,
  response: ModelResponse | null,
): CostRecord {
  const usage = response?.usage;
  const item = request.metadata?.["item"];
  return {
    callId,
    agent: asAgent(request.agent.id),
    item: typeof item === "string" && item !== "" ? item : (options.item ?? "unknown"),
    provider: "anthropic-api",
    configuredModel: options.model,
    servedModels: servedModelsOf(response),
    sessionId: null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadInputTokens ?? null,
    cacheWriteTokens: usage?.cacheWriteInputTokens ?? null,
    costUsd: null,
    costSource: "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    outcome,
  };
}

/** Wraps Omega's Anthropic provider so every call is reserved, recorded and tagged with its served model. */
export function recordedApiProvider(inner: ModelProvider, options: AgentProviderOptions): ModelProvider {
  return Object.create(inner, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        const agent = asAgent(request.agent.id);
        const callId = randomUUID();
        options.reserve?.(callId, callBudgetUsd(options, agent));
        const startedAt = new Date().toISOString();
        let response: ModelResponse | null = null;
        let outcome: CallOutcome = "error";
        try {
          response = await inner.generate(request);
          outcome = "ok";
          const served = servedModelsOf(response);
          if (served.length === 0) {
            throw new Error("The API response does not name the model that served the call, so its independence cannot be checked.");
          }
          return { ...response, metadata: { ...response.metadata, servedModels: served, callId } };
        } finally {
          options.onCost(recordFor(request, options, callId, startedAt, outcome, response));
        }
      },
    },
  }) as ModelProvider;
}

/** The provider for `options.model`, by the explicit setting. */
export function createAgentProvider(options: AgentProviderOptions): ModelProvider {
  const env = options.env ?? process.env;
  if (selectProviderKind(env) === "claude-cli") {
    return createClaudeCliProvider({
      model: options.model,
      finalSchemas: options.finalSchemas,
      maxBudgetUsd: options.maxBudgetUsd,
      ...(options.agentBudgetsUsd === undefined ? {} : { agentBudgetsUsd: options.agentBudgetsUsd }),
      onCost: options.onCost,
      env,
      ...(options.reserve === undefined ? {} : { reserve: options.reserve }),
      ...(options.item === undefined ? {} : { item: options.item }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.runner === undefined ? {} : { runner: options.runner }),
    });
  }
  const key = env[API_KEY_VARIABLE];
  if (key === undefined || key === "") {
    throw new ClaudeCliError(`${PROVIDER_VARIABLE}=anthropic-api needs ${API_KEY_VARIABLE} to be set.`, "executable");
  }
  const inner = new AnthropicMessagesProvider({
    id: options.model,
    model: options.model,
    authMode: "apiKey",
    token: () => key,
    ...(options.timeoutMs === undefined ? {} : { totalTimeoutMs: options.timeoutMs }),
  });
  return recordedApiProvider(inner, options);
}
