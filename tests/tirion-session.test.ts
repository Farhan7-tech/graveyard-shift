import { describe, expect, it } from "vitest";
import {
  buildTirionSessionRecord,
  hasSession,
  microsToUsd,
  sanitizeChangedFiles,
  servedModels,
  toJsonLine,
} from "../src/evidence/tirion-session.js";

const input = {
  task: "t03",
  started: "2026-12-17T10:00:00Z",
  finished: "2026-12-17T10:05:00Z",
  files: ["package.json", "src\\env.ts"],
};

const result = {
  schema_version: 1,
  session_id: "sess-1",
  outcome: { status: "completed" },
  exit_code: 0,
  final_text: "SECRET FINAL TEXT",
  configured_model: "cfg-model",
  effective_model: "eff-model",
  tools: { calls: 5, successes: 4, errors: 1, denials: 0 },
  permissions: { mode: "allow-and-record", auto_approved: 2, denied: 0 },
  usage: {
    turn: { input_tokens: 10, output_tokens: 20 },
    session: {
      estimated_usd_micros: 1_500_000,
      provider_requests: [
        { lane: "main", served_model: "sonnet-x" },
        { lane: "task", served_model: "haiku-x" },
        { lane: "main", served_model: "sonnet-x" },
      ],
    },
  },
};

describe("buildTirionSessionRecord", () => {
  it("builds a record without final_text", () => {
    const record = buildTirionSessionRecord(result, input);
    expect(record).toMatchObject({
      task: "t03",
      session_id: "sess-1",
      outcome_status: "completed",
      exit_code: 0,
      configured_model: "cfg-model",
      effective_model: "eff-model",
      served_models: ["haiku-x", "sonnet-x"],
      cost_usd: 1.5,
      changed_files: ["package.json", "src/env.ts"],
      usage_turn: { input_tokens: 10, output_tokens: 20 },
    });
    expect(toJsonLine(record)).not.toContain("SECRET FINAL TEXT");
  });

  it("keeps configured_model without inventing effective_model", () => {
    const record = buildTirionSessionRecord(
      { schema_version: 1, session_id: "s", configured_model: "cfg" },
      input,
    );
    expect(record.configured_model).toBe("cfg");
    expect(record.effective_model).toBeNull();
    expect(record.served_models).toEqual([]);
    expect(record.cost_usd).toBeNull();
    expect(record.outcome_status).toBeNull();
    expect(record.tool_calls.calls).toBeNull();
    expect(record.usage_turn).toBeNull();
  });

  it("allowlists permissions and usage_turn fields", () => {
    const record = buildTirionSessionRecord(
      {
        schema_version: 1,
        session_id: "s",
        permissions: {
          mode: "allow-and-record",
          auto_approved: 2,
          denied: "x",
          rules: [{ path: "C:\\secret" }],
          nested: { leak: "yes" },
        },
        usage: {
          turn: {
            input_tokens: 1,
            output_tokens: 2,
            reasoning_output_tokens: 3,
            cached_input_tokens: 4,
            cache_write_input_tokens: 5,
            prompt: "leak",
            details: { leak: 1 },
            total_tokens: 99,
            bad: "7",
          },
        },
      },
      input,
    );
    expect(record.permissions).toEqual({ mode: "allow-and-record", auto_approved: 2, denied: null });
    expect(record.usage_turn).toEqual({
      input_tokens: 1,
      output_tokens: 2,
      reasoning_output_tokens: 3,
      cached_input_tokens: 4,
      cache_write_input_tokens: 5,
    });
    const line = toJsonLine(record);
    expect(line).not.toContain("leak");
    expect(line).not.toContain("secret");
  });

  it("sets permissions and usage_turn to null when they are not objects", () => {
    const record = buildTirionSessionRecord(
      { schema_version: 1, session_id: "s", permissions: "x", usage: { turn: [1] } },
      input,
    );
    expect(record.permissions).toBeNull();
    expect(record.usage_turn).toBeNull();
  });

  it("rejects bad input", () => {
    expect(() => buildTirionSessionRecord(null, input)).toThrow(/object/);
    expect(() => buildTirionSessionRecord({ schema_version: 2 }, input)).toThrow(/schema_version/);
    expect(() => buildTirionSessionRecord({ schema_version: 1 }, input)).toThrow(/session_id/);
    expect(() => buildTirionSessionRecord(result, { ...input, started: "yesterday" })).toThrow(/ISO/);
    expect(() => buildTirionSessionRecord(result, { ...input, task: " " })).toThrow(/task/);
  });
});

describe("helpers", () => {
  it("drops absolute and traversing paths", () => {
    expect(sanitizeChangedFiles(["a/b.ts", "C:\\x\\y", "/etc/p", "../z", "", "~/q"])).toEqual(["a/b.ts"]);
  });

  it("collects sorted unique served models", () => {
    expect(
      servedModels([{ served_model: "b" }, { served_model: "a" }, { served_model: "b" }, { served_model: "" }, { lane: "x" }, { served_model: 3 }, null, "s"]),
    ).toEqual(["a", "b"]);
    expect(servedModels([{ served_model: "b" }, { served_model: "B" }, { served_model: "a" }])).toEqual([
      "B",
      "a",
      "b",
    ]);
    expect(servedModels(undefined)).toEqual([]);
    expect(servedModels({})).toEqual([]);
  });

  it("converts micros only when present", () => {
    expect(microsToUsd(250_000)).toBe(0.25);
    expect(microsToUsd(undefined)).toBeNull();
    expect(microsToUsd("1")).toBeNull();
  });

  it("redacts secrets in the JSON line", () => {
    const secret = "gh" + "p_" + "A1b2C3d4E5".repeat(3);
    const line = toJsonLine(buildTirionSessionRecord(result, { ...input, task: `x ${secret}` }));
    expect(line).not.toContain(secret);
  });

  it("redacts secrets after newline, tab and in keys and nested values", () => {
    const secret = "gh" + "p_" + "A1b2C3d4E5".repeat(3);
    const line = toJsonLine(
      buildTirionSessionRecord(result, {
        ...input,
        task: `a\n${secret}`,
        files: [`dir/x\t${secret}.ts`, `${secret}/y.ts`],
      }),
    );
    expect(line).not.toContain(secret);
    expect(line).not.toContain("A1b2C3d4E5A1b2C3d4E5");
  });

  it("detects duplicate session ids", () => {
    const jsonl = `${JSON.stringify({ session_id: "a" })}\nnot json\n\n`;
    expect(hasSession(jsonl, "a")).toBe(true);
    expect(hasSession(jsonl, "b")).toBe(false);
  });
});
