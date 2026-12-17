/**
 * Runs one Omega agent to completion through OmegaRuntime. Both the Triager and the Auditor go through here,
 * so the safety settings live in one place: no transparent retries (a retry would spend twice), a hard
 * ceiling of model calls, no tracing side effects, and a record of which models actually served the calls.
 */
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { compareCodeUnits } from "../compare.js";
import { isRecord } from "../json.js";

/** Most model calls (turns) one agent run may make. */
export const MAX_AGENT_MODEL_CALLS = 8;

export type AgentRunFailure = "limit" | "runtime" | "output";

/** The run did not produce a usable answer. `cause` keeps the original typed error. */
export class AgentRunError extends Error {
  override readonly name = "AgentRunError";
  constructor(
    message: string,
    readonly reason: AgentRunFailure,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
  }
}

export interface AgentRunSettings {
  readonly provider: ModelProvider;
  readonly spec: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly input: string;
  readonly item: string;
  readonly maxModelCalls?: number;
  readonly signal?: AbortSignal;
}

export interface AgentRunResult {
  /** The agent's final answer text. */
  readonly content: string;
  readonly modelCalls: number;
  /** Models that served the calls, as the provider reported them. */
  readonly servedModels: readonly string[];
}

function servedModelsOf(response: ModelResponse): string[] {
  const served = response.metadata?.["servedModels"];
  return Array.isArray(served) ? served.filter((m): m is string => typeof m === "string") : [];
}

/** A view of `provider` that counts calls and remembers the models that served them. */
function observe(provider: ModelProvider, served: Set<string>, counter: { calls: number }): ModelProvider {
  return Object.create(provider, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        counter.calls += 1;
        const response = await provider.generate(request);
        for (const model of servedModelsOf(response)) served.add(model);
        return response;
      },
    },
  }) as ModelProvider;
}

function describeFailure(error: unknown): { message: string; reason: AgentRunFailure } {
  const code = isRecord(error) ? error["code"] : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const limit = typeof code === "string" && code.startsWith("OMEGA_") && code.endsWith("_LIMIT");
  return { message, reason: limit ? "limit" : "runtime" };
}

export async function runAgentOnce(settings: AgentRunSettings): Promise<AgentRunResult> {
  const served = new Set<string>();
  const counter = { calls: 0 };
  const limit = settings.maxModelCalls ?? MAX_AGENT_MODEL_CALLS;
  const providers = new ProviderRegistry().register(observe(settings.provider, served, counter));
  const tools = new ToolRegistry({ validateInput: true });
  for (const definition of settings.tools) tools.register(definition);
  const runtime = new OmegaRuntime({
    providers,
    tools,
    maxTurns: limit,
    onTurnLimit: "error",
    maxModelCalls: limit,
    onModelCallLimit: "throw",
    modelRetry: false,
    autoTracing: false,
    contextCapture: "off",
    preFinishCheck: false,
  });
  try {
    const output = await runtime.run(settings.spec, {
      input: settings.input,
      metadata: { item: settings.item },
      ...(settings.signal === undefined ? {} : { signal: settings.signal }),
    });
    if (typeof output.content !== "string" || output.content.trim() === "") {
      throw new AgentRunError("The agent returned no text answer.", "output");
    }
    if (output.stopReason !== undefined) {
      throw new AgentRunError(`The agent stopped early (${output.stopReason}).`, "limit");
    }
    return { content: output.content, modelCalls: counter.calls, servedModels: [...served].sort(compareCodeUnits) };
  } catch (error) {
    if (error instanceof AgentRunError) throw error;
    const failure = describeFailure(error);
    throw new AgentRunError(failure.message, failure.reason, { cause: error });
  }
}

/**
 * Parses a JSON object from an agent's answer. The CLI provider returns pure JSON; a plain API model may wrap
 * it in a code fence, which is removed. Anything else is refused.
 */
export function parseJsonAnswer(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const text = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new AgentRunError("The agent's answer is not valid JSON.", "output", { cause: error });
  }
}
