import { describe, expect, it } from "vitest";
import { ClaudeCliError, type CliRunner } from "../../src/agents/claude-cli-provider.js";
import { createAgentProvider, recordedApiProvider, selectProviderKind, type AgentProviderOptions } from "../../src/agents/provider-factory.js";
import type { CostRecord } from "../../src/contracts.js";
import { ScriptedProvider, finalTurn } from "../helpers/agent-fixtures.js";

const MODEL = "claude-sonnet-5-5";
const agentSpec = { id: "triager", name: "t", instructions: "i", model: MODEL };

function options(over: Partial<AgentProviderOptions> = {}): AgentProviderOptions & { costs: CostRecord[]; reservations: string[] } {
  const costs: CostRecord[] = [];
  const reservations: string[] = [];
  return {
    model: MODEL,
    finalSchemas: { triager: { type: "object" } },
    maxBudgetUsd: 0.5,
    item: "item-1",
    onCost: (r) => costs.push(r),
    reserve: (id) => reservations.push(id),
    costs,
    reservations,
    ...over,
  };
}

describe("selectProviderKind", () => {
  it("defaults to the CLI and needs an explicit setting for the API", () => {
    expect(selectProviderKind({})).toBe("claude-cli");
    expect(selectProviderKind({ GRAVEYARD_MODEL_PROVIDER: "" })).toBe("claude-cli");
    expect(selectProviderKind({ GRAVEYARD_MODEL_PROVIDER: "claude-cli" })).toBe("claude-cli");
    expect(selectProviderKind({ GRAVEYARD_MODEL_PROVIDER: "anthropic-api" })).toBe("anthropic-api");
    expect(selectProviderKind({ ANTHROPIC_API_KEY: "present-but-not-selected" })).toBe("claude-cli");
    expect(() => selectProviderKind({ GRAVEYARD_MODEL_PROVIDER: "other" })).toThrow(/must be/);
  });
});

describe("createAgentProvider", () => {
  it("builds the CLI provider by default", async () => {
    const runner: CliRunner = async () => ({
      exitCode: 0, stderr: "", timedOut: false, failure: null,
      stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.1, structured_output: { final: { a: 1 } }, modelUsage: { [MODEL]: { inputTokens: 1, outputTokens: 1 } } }),
    });
    const o = options({ runner, env: {} });
    const provider = createAgentProvider(o);
    expect(provider.id).toBe(MODEL);
    const response = await provider.generate({ agent: agentSpec, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
    expect(response.content).toBe('{"a":1}');
    expect(o.costs[0]?.provider).toBe("claude-cli");
    expect(o.reservations).toHaveLength(1);
  });

  it("refuses the API route without a key and never mentions a key value", () => {
    expect(() => createAgentProvider(options({ env: { GRAVEYARD_MODEL_PROVIDER: "anthropic-api" } }))).toThrow(ClaudeCliError);
  });

  it("builds Omega's Anthropic provider only when explicitly selected", () => {
    const provider = createAgentProvider(options({ env: { GRAVEYARD_MODEL_PROVIDER: "anthropic-api", ANTHROPIC_API_KEY: "test-key-not-real" } }));
    expect(provider.id).toBe(MODEL);
    expect(provider.constructor.name).not.toBe("Object");
  });
});

describe("recordedApiProvider", () => {
  it("takes the served model from the response, not from the configuration", async () => {
    const inner = new ScriptedProvider(MODEL, [{ ...finalTurn(MODEL, { a: 1 }), raw: { model: "claude-sonnet-5-5-20251001" } }]);
    const o = options();
    const response = await recordedApiProvider(inner, o).generate({ agent: agentSpec, messages: [], tools: [], modalities: ["text"] });
    expect(response.metadata).toMatchObject({ servedModels: ["claude-sonnet-5-5-20251001"] });
    expect(o.costs[0]?.servedModels).toEqual(["claude-sonnet-5-5-20251001"]);
    expect(o.costs[0]?.configuredModel).toBe(MODEL);
  });

  it("refuses a response that does not name its model, and still records the call", async () => {
    const o = options();
    const provider = recordedApiProvider(new ScriptedProvider(MODEL, [finalTurn(MODEL, { a: 1 })]), o);
    await expect(provider.generate({ agent: agentSpec, messages: [], tools: [], modalities: ["text"] })).rejects.toThrow(/does not name the model/);
    expect(o.costs[0]).toMatchObject({ servedModels: [], configuredModel: MODEL });
  });

  it("reserves, tags the served model and records an unknown cost", async () => {
    const inner = new ScriptedProvider(MODEL, [{ ...finalTurn(MODEL, { a: 1 }), raw: { model: MODEL }, usage: { inputTokens: 10, outputTokens: 4 } }]);
    const o = options();
    const provider = recordedApiProvider(inner, o);
    const response = await provider.generate({ agent: agentSpec, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"], metadata: { item: "from-run" } });
    expect(response.metadata).toMatchObject({ servedModels: [MODEL] });
    expect(o.reservations).toHaveLength(1);
    expect(o.costs[0]).toMatchObject({ provider: "anthropic-api", item: "from-run", inputTokens: 10, outputTokens: 4, costUsd: null, costSource: "unknown", outcome: "ok" });
  });

  it("records a failed call with no served model", async () => {
    const o = options();
    const provider = recordedApiProvider(new ScriptedProvider(MODEL, [new Error("503")]), o);
    await expect(provider.generate({ agent: agentSpec, messages: [], tools: [], modalities: ["text"] })).rejects.toThrow("503");
    expect(o.costs[0]).toMatchObject({ outcome: "error", servedModels: [], costSource: "unknown", item: "item-1" });
  });

  it("does not call the model when the reservation is refused", async () => {
    const inner = new ScriptedProvider(MODEL, [finalTurn(MODEL, {})]);
    const o = options({ reserve: () => { throw new Error("limit"); } });
    await expect(recordedApiProvider(inner, o).generate({ agent: agentSpec, messages: [], tools: [], modalities: ["text"] })).rejects.toThrow("limit");
    expect(inner.requests).toHaveLength(0);
    expect(o.costs).toHaveLength(0);
  });
});
