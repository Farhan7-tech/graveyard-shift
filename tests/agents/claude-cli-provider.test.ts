import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelRequest, ModelToolSchema } from "@future-agi/omega-core";
import {
  CLAUDE_VARIABLE,
  ClaudeCliError,
  ClaudeCliResultError,
  ClaudeCliSchemaError,
  ClaudeCliTimeoutError,
  claudeExecutable,
  cliEnvironment,
  createClaudeCliProvider,
  interpretStructured,
  parseCliOutput,
  spawnRunner,
  type CliInvocation,
  type CliOutcome,
  type CliRunner,
} from "../../src/agents/claude-cli-provider.js";
import type { CostRecord } from "../../src/contracts.js";

const spec = (id = "triager"): AgentSpec => ({ id, name: id, instructions: "Be careful.", model: "claude-sonnet-5-5" });

const SEARCH_TOOL: ModelToolSchema = {
  name: "search_sources",
  description: "Search the sources.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};

function request(over: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: spec(),
    messages: [
      { role: "system", content: "Be careful." },
      { role: "user", content: "Cluster c1: look at isValid." },
    ],
    tools: [SEARCH_TOOL],
    modalities: ["text"],
    ...over,
  };
}

const USAGE = {
  "claude-sonnet-5-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 40, costUSD: 0.05 },
};

function cliJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1234,
    total_cost_usd: 0.05,
    session_id: "sess-1",
    result: "",
    structured_output: { final: { ok: true } },
    modelUsage: USAGE,
    ...over,
  });
}

const ok = (stdout: string): CliOutcome => ({ exitCode: 0, stdout, stderr: "", timedOut: false, failure: null });

interface Harness {
  readonly invocations: CliInvocation[];
  readonly costs: CostRecord[];
  readonly reservations: [string, number][];
  provider: ReturnType<typeof createClaudeCliProvider>;
}

function harness(outcome: CliOutcome | (() => CliOutcome), over: Partial<Parameters<typeof createClaudeCliProvider>[0]> = {}): Harness {
  const invocations: CliInvocation[] = [];
  const costs: CostRecord[] = [];
  const reservations: [string, number][] = [];
  const runner: CliRunner = async (inv) => {
    invocations.push(inv);
    return typeof outcome === "function" ? outcome() : outcome;
  };
  const provider = createClaudeCliProvider({
    model: "claude-sonnet-5-5",
    finalSchemas: { triager: { type: "object" }, auditor: { type: "object" } },
    maxBudgetUsd: 0.75,
    item: "item-1",
    onCost: (r) => costs.push(r),
    reserve: (id, amount) => reservations.push([id, amount]),
    runner,
    executable: "/fixed/claude",
    now: () => 1_700_000_000_000,
    newCallId: () => "call-fixed",
    ...over,
  });
  return { invocations, costs, reservations, provider };
}

describe("createClaudeCliProvider", () => {
  it("turns a final answer into content, usage and one provider-reported cost record", async () => {
    const h = harness(ok(cliJson()));
    const response = await h.provider.generate(request());
    expect(response.content).toBe('{"ok":true}');
    expect(response.toolCalls).toBeUndefined();
    expect(response.usage).toMatchObject({
      inputTokens: 440,
      outputTokens: 20,
      cacheReadInputTokens: 300,
      cacheWriteInputTokens: 40,
      providerReportedCost: 0.05,
    });
    expect(response.metadata).toMatchObject({ servedModels: ["claude-sonnet-5-5"] });
    expect(h.costs).toEqual([
      {
        callId: "call-fixed",
        agent: "triager",
        item: "item-1",
        provider: "claude-cli",
        configuredModel: "claude-sonnet-5-5",
        servedModels: ["claude-sonnet-5-5"],
        sessionId: "sess-1",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 300,
        cacheWriteTokens: 40,
        costUsd: 0.05,
        costSource: "provider_reported",
        startedAt: "2023-11-14T22:13:20.000Z",
        finishedAt: "2023-11-14T22:13:20.000Z",
        outcome: "ok",
      },
    ]);
  });

  it("runs the CLI with an argv array, a stdin prompt, the budget and the isolation flags", async () => {
    const h = harness(ok(cliJson()));
    await h.provider.generate(request());
    const inv = h.invocations[0];
    expect(inv?.executable).toBe("/fixed/claude");
    const args = inv?.args ?? [];
    expect(args.slice(0, 5)).toEqual(["-p", "--output-format", "json", "--model", "claude-sonnet-5-5"]);
    for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.75");
    expect(args[args.indexOf("--system-prompt") + 1]).toContain("Be careful.");
    expect(args[args.indexOf("--system-prompt") + 1]).toContain("search_sources");
    expect(inv?.stdin).toContain("Cluster c1: look at isValid.");
    expect(inv?.stdin).not.toContain("Be careful.");
    expect(h.reservations).toEqual([["call-fixed", 0.75]]);
  });

  it("states the tool protocol with an example call per tool and says that every tool stays available", async () => {
    const h = harness(ok(cliJson()));
    const checkTool: ModelToolSchema = {
      name: "check_code",
      description: "Check literals.",
      inputSchema: { type: "object", properties: { texts: { type: "array", items: { type: "string" } } }, required: ["texts"] },
    };
    await h.provider.generate(request({ tools: [SEARCH_TOOL, checkTool] }));
    const args = h.invocations[0]?.args ?? [];
    const system = args[args.indexOf("--system-prompt") + 1] ?? "";
    expect(system).toContain('example call: {"tool_call":{"name":"search_sources","arguments":{"query":"<text>"}}}');
    expect(system).toContain('example call: {"tool_call":{"name":"check_code","arguments":{"texts":["<text>"]}}}');
    expect(system).toContain("Every tool listed below is available in every turn");
    expect(system).toContain("Never write that a tool was unavailable");
    expect(system).toContain('{"ok":false,"error":...}');
  });

  it("allows a tool call or a final answer in the schema when tools are offered, final only otherwise", async () => {
    const withTools = harness(ok(cliJson()));
    await withTools.provider.generate(request());
    const schema = JSON.parse(withTools.invocations[0]?.args[withTools.invocations[0].args.indexOf("--json-schema") + 1] ?? "{}");
    expect(Object.keys(schema.properties)).toEqual(["tool_call", "final"]);
    expect(schema.properties.tool_call.properties.name.enum).toEqual(["search_sources"]);

    const without = harness(ok(cliJson()));
    await without.provider.generate(request({ tools: [], toolChoice: "none" }));
    const plain = JSON.parse(without.invocations[0]?.args[without.invocations[0].args.indexOf("--json-schema") + 1] ?? "{}");
    expect(Object.keys(plain.properties)).toEqual(["final"]);
    expect(plain.required).toEqual(["final"]);
  });

  it("maps a tool call to ModelResponse.toolCalls", async () => {
    const h = harness(ok(cliJson({ structured_output: { tool_call: { name: "search_sources", arguments: { query: "isbn" } } } })));
    const response = await h.provider.generate(request());
    expect(response.content).toBe("");
    expect(response.toolCalls).toEqual([{ id: "call_call-fixed", name: "search_sources", arguments: { query: "isbn" } }]);
  });

  it("renders earlier tool calls and results into the prompt", async () => {
    const h = harness(ok(cliJson()));
    await h.provider.generate(
      request({
        messages: [
          { role: "system", content: "Be careful." },
          { role: "user", content: "start" },
          { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "search_sources", arguments: { query: "isbn" } }] },
          { role: "tool", content: '{"matches":[]}', toolCallId: "t1" },
        ],
      }),
    );
    const stdin = h.invocations[0]?.stdin ?? "";
    expect(stdin).toContain('tool_call t1: {"name":"search_sources","arguments":{"query":"isbn"}}');
    expect(stdin).toContain('[tool result t1]\n{"matches":[]}');
  });

  it("reports unknown cost as unknown, never as zero", async () => {
    const h = harness(ok(cliJson({ total_cost_usd: undefined, modelUsage: { m: { inputTokens: 1, outputTokens: 2 } } })));
    await h.provider.generate(request());
    expect(h.costs[0]).toMatchObject({ costUsd: null, costSource: "unknown", outcome: "ok" });
  });

  it("falls back to summed per-model costs when the total is missing", async () => {
    const usage = { a: { costUSD: 0.01 }, b: { costUSD: 0.02 } };
    const h = harness(ok(cliJson({ total_cost_usd: undefined, modelUsage: usage })));
    await h.provider.generate(request());
    expect(h.costs[0]?.costUsd).toBeCloseTo(0.03);
    expect(h.costs[0]?.servedModels).toEqual(["a", "b"]);
  });

  it("throws a typed error for is_error and still records the cost it reported", async () => {
    const h = harness(ok(cliJson({ is_error: true, subtype: "error_max_budget_usd", result: "budget exceeded", structured_output: undefined })));
    await expect(h.provider.generate(request())).rejects.toBeInstanceOf(ClaudeCliResultError);
    expect(h.costs).toHaveLength(1);
    expect(h.costs[0]).toMatchObject({ outcome: "error", costUsd: 0.05, costSource: "provider_reported" });
  });

  it("throws a timeout error and records an unknown cost", async () => {
    const h = harness({ exitCode: null, stdout: "", stderr: "", timedOut: true, failure: null }, { timeoutMs: 5 });
    await expect(h.provider.generate(request())).rejects.toBeInstanceOf(ClaudeCliTimeoutError);
    expect(h.costs[0]).toMatchObject({ outcome: "timeout", costUsd: null, costSource: "unknown", servedModels: [] });
  });

  it("fails on a spawn failure, a non-zero exit without JSON, and output that is not JSON", async () => {
    const spawnFailure = harness({ exitCode: null, stdout: "", stderr: "", timedOut: false, failure: "ENOENT" });
    await expect(spawnFailure.provider.generate(request())).rejects.toMatchObject({ kind: "spawn" });

    const exit = harness({ exitCode: 1, stdout: "", stderr: "boom " + "sk-ant-" + "abcdefghijklmnopqrstuvwxyz", timedOut: false, failure: null });
    const error = await exit.provider.generate(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeCliError);
    expect((error as ClaudeCliError).kind).toBe("exit");
    expect((error as ClaudeCliError).message).not.toContain("sk-ant-" + "abc");
    expect(exit.costs[0]?.outcome).toBe("error");

    const garbled = harness(ok("not json at all"));
    await expect(garbled.provider.generate(request())).rejects.toBeInstanceOf(ClaudeCliSchemaError);
    expect(garbled.costs[0]?.outcome).toBe("invalid_output");
  });

  it.each([
    ["both tool_call and final", { tool_call: { name: "search_sources", arguments: {} }, final: {} }],
    ["an empty object", {}],
    ["an unoffered tool", { tool_call: { name: "delete_everything", arguments: {} } }],
    ["a tool call with extra keys", { tool_call: { name: "search_sources", arguments: {}, extra: 1 } }],
    ["non-object arguments", { tool_call: { name: "search_sources", arguments: "q" } }],
    ["a null final", { final: null }],
    ["an unknown key", { answer: {} }],
    ["an array", [1]],
  ])("rejects structured output with %s", async (_name, structured) => {
    const h = harness(ok(cliJson({ structured_output: structured })));
    await expect(h.provider.generate(request())).rejects.toBeInstanceOf(ClaudeCliSchemaError);
    expect(h.costs[0]?.outcome).toBe("invalid_output");
    expect(h.costs[0]?.costUsd).toBe(0.05);
  });

  it("refuses a tool call when no tools were offered", () => {
    expect(() => interpretStructured({ tool_call: { name: "x", arguments: {} } }, [])).toThrow(ClaudeCliSchemaError);
  });

  it("refuses before spending when the reservation hook throws", async () => {
    const h = harness(ok(cliJson()), {
      reserve: () => {
        throw new Error("over the limit");
      },
    });
    await expect(h.provider.generate(request())).rejects.toThrow("over the limit");
    expect(h.invocations).toHaveLength(0);
    expect(h.costs).toHaveLength(0);
  });

  it("refuses an agent it has no schema for and an id outside the known agents", async () => {
    const h = harness(ok(cliJson()), { finalSchemas: { triager: { type: "object" } } });
    await expect(h.provider.generate(request({ agent: spec("auditor") }))).rejects.toMatchObject({ kind: "input" });
    await expect(h.provider.generate(request({ agent: spec("writer-x") }))).rejects.toMatchObject({ kind: "input" });
    expect(h.invocations).toHaveLength(0);
  });

  it("takes the item from run metadata and refuses a call with no item", async () => {
    const h = harness(ok(cliJson()));
    await h.provider.generate(request({ metadata: { item: "item-from-run" } }));
    expect(h.costs[0]?.item).toBe("item-from-run");
    const bare = harness(ok(cliJson()), { item: undefined as unknown as string });
    await expect(bare.provider.generate(request())).rejects.toMatchObject({ kind: "input" });
  });

  it("refuses a model name that could pass as a flag and a non-positive budget", () => {
    const base = { finalSchemas: {}, onCost: () => undefined };
    expect(() => createClaudeCliProvider({ ...base, model: "--dangerous", maxBudgetUsd: 1 })).toThrow(ClaudeCliError);
    expect(() => createClaudeCliProvider({ ...base, model: "claude-opus-5-5", maxBudgetUsd: 0 })).toThrow(ClaudeCliError);
  });

  it("refuses a system prompt too long for a command line", async () => {
    const h = harness(ok(cliJson()));
    const huge = request({ messages: [{ role: "system", content: "x".repeat(40_000) }, { role: "user", content: "go" }] });
    await expect(h.provider.generate(huge)).rejects.toMatchObject({ kind: "input" });
    expect(h.invocations).toHaveLength(0);
  });

  it("serves its model id so an agent's model selects it", () => {
    expect(harness(ok(cliJson())).provider.id).toBe("claude-sonnet-5-5");
  });
});

describe("the environment of claude -p", () => {
  const parent = {
    PATH: "/usr/bin",
    HOME: "/home/x",
    LANG: "C.UTF-8",
    TMPDIR: "/tmp",
    CLAUDE_CONFIG_DIR: "/home/x/.claude",
    ANTHROPIC_API_KEY: "test-key-not-real",
    GITHUB_TOKEN: "ghp_not_real",
    SONAR_TOKEN: "squ_not_real",
    ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
    NPM_TOKEN: "x",
  };

  it("passes only the allowlisted variables to the child", async () => {
    const h = harness(ok(cliJson()), { env: parent });
    await h.provider.generate(request());
    expect(h.invocations[0]?.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/x",
      LANG: "C.UTF-8",
      TMPDIR: "/tmp",
      CLAUDE_CONFIG_DIR: "/home/x/.claude",
      ANTHROPIC_API_KEY: "test-key-not-real",
    });
  });

  it("never passes other credentials, matches names without regard to case, and adds nothing that is absent", () => {
    const env = cliEnvironment({ Path: "C:\\bin", SystemRoot: "C:\\Windows", GITHUB_TOKEN: "t", SONAR_TOKEN: "t", USERPROFILE: "" });
    expect(env).toEqual({ Path: "C:\\bin", SystemRoot: "C:\\Windows" });
    expect(Object.keys(cliEnvironment({}))).toEqual([]);
  });
});

describe("parseCliOutput", () => {
  it("accepts an event array and picks the result event", () => {
    const parsed = parseCliOutput(JSON.stringify([{ type: "system" }, JSON.parse(cliJson())]));
    expect(parsed.isError).toBe(false);
    expect(parsed.sessionId).toBe("sess-1");
  });

  it("requires a boolean is_error", () => {
    expect(() => parseCliOutput(JSON.stringify({ result: "x" }))).toThrow(ClaudeCliSchemaError);
  });

  it("uses JSON in result when structured_output is absent", () => {
    const parsed = parseCliOutput(cliJson({ structured_output: undefined, result: '{"final":{"a":1}}' }));
    expect(interpretStructured(JSON.parse(parsed.resultText ?? "null"), [])).toEqual({ kind: "final", value: { a: 1 } });
  });
});

describe("claudeExecutable", () => {
  it("prefers GRAVEYARD_CLAUDE when it is absolute and exists", () => {
    const exists = (p: string): boolean => p === "/opt/claude";
    expect(claudeExecutable({ env: { [CLAUDE_VARIABLE]: "/opt/claude" }, platform: "linux", exists })).toBe("/opt/claude");
    expect(() => claudeExecutable({ env: { [CLAUDE_VARIABLE]: "claude" }, platform: "linux", exists })).toThrow(/absolute/);
    expect(() => claudeExecutable({ env: { [CLAUDE_VARIABLE]: "/missing/claude" }, platform: "linux", exists })).toThrow(/does not exist/);
  });

  it("looks in %USERPROFILE%/.local/bin on Windows and never uses PATH", () => {
    const seen: string[] = [];
    const exists = (p: string): boolean => {
      seen.push(p);
      return p.endsWith("claude.exe");
    };
    const found = claudeExecutable({ env: { USERPROFILE: "C:\\Users\\x", PATH: "C:\\evil" }, platform: "win32", home: "C:\\Users\\x", exists });
    expect(found).toMatch(/\.local[\\/]bin[\\/]claude\.exe$/);
    expect(seen.every((p) => !p.includes("evil"))).toBe(true);
  });

  it("explains how to fix a missing install", () => {
    expect(() => claudeExecutable({ env: {}, platform: "linux", home: "/home/x", exists: () => false })).toThrow(/GRAVEYARD_CLAUDE/);
  });
});

describe("spawnRunner", () => {
  const base = { executable: process.execPath, timeoutMs: 20_000, env: process.env };

  it("passes the prompt on stdin and returns stdout", async () => {
    const result = await spawnRunner({ ...base, args: ["-e", "process.stdin.pipe(process.stdout)"], stdin: "héllo" });
    expect(result).toMatchObject({ exitCode: 0, stdout: "héllo", timedOut: false, failure: null });
  });

  it("kills a process that outlives the timeout", async () => {
    const result = await spawnRunner({ ...base, timeoutMs: 300, args: ["-e", "setTimeout(() => {}, 60000)"], stdin: "" });
    expect(result.timedOut).toBe(true);
  });

  it("reports a program that cannot start", async () => {
    const result = await spawnRunner({ ...base, executable: process.execPath + ".does-not-exist", args: [], stdin: "" });
    expect(result.failure).not.toBeNull();
  });
});
