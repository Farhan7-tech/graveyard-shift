import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCliError, EXPECTED_CLI_TURNS, isAgentCallFailure, parseCliOutput } from "../../src/agents/claude-cli-provider.js";
import { providerSupportsTools } from "../../src/agents/provider-factory.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { computeReport, renderMarkdown } from "../../src/pipeline/report.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const OLD_ITEMS = `CREATE TABLE gs_items (
  item_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, cluster_id TEXT NOT NULL, class_name TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN
    ('accepted','held_unsupported','suspected_bug','uncertain','deferred','rejected','already_killed','infrastructure_error')),
  reasons TEXT NOT NULL, rounds INTEGER NOT NULL, commit_id TEXT, started_at TEXT, finished_at TEXT NOT NULL,
  seconds REAL NOT NULL, costs TEXT NOT NULL)`;

const item = (itemId: string, disposition: "deferred" | "agent_failure") => ({
  itemId, clusterId: "c", className: "X", disposition, reasons: ["r"], rounds: 0, commit: null, startedAt: null, finishedAt: "2026-01-01T00:00:00Z", seconds: 1, costs: {},
});

describe("agent_failure", () => {
  it("is accepted by a state directory written before it existed, which keeps its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "gs-old-"));
    dirs.push(dir);
    const path = join(dir, "ledger.sqlite");
    const old = new DatabaseSync(path);
    old.exec(OLD_ITEMS);
    old.prepare("INSERT INTO gs_items VALUES ('i1','camp','c','X','deferred','[\"r\"]',0,NULL,NULL,'2026-01-01T00:00:00Z',1,'{}')").run();
    old.close();
    const store = OutcomesStore.open(path);
    try {
      store.recordItem("camp", item("i2", "agent_failure"));
      expect(store.items("camp").map((i) => [i.itemId, i.disposition])).toEqual([["i1", "deferred"], ["i2", "agent_failure"]]);
    } finally {
      store.close();
    }
    const again = OutcomesStore.open(path, { readOnly: true });
    try {
      expect(again.items("camp")).toHaveLength(2);
    } finally {
      again.close();
    }
  });

  it("is reported apart from deferred, and the two cost amounts are shown separately", () => {
    const records = [{ ...item("i1", "deferred"), stageSeconds: {} }, { ...item("i2", "agent_failure"), stageSeconds: {} }, { ...item("i3", "agent_failure"), stageSeconds: {} }];
    const bucket = (knownUsd: number) => ({ calls: 1, knownUsd, unknownCalls: 0, chargedUsd: knownUsd });
    const report = computeReport({
      campaign: "camp", items: records, mutations: [], acceptedTests: [], stageTotals: {}, openClusters: 0, budget: null,
      costsByAgent: { writer: bucket(1.5), triager: bucket(0.25), auditor: bucket(0.5) },
    });
    expect(report.clusters).toMatchObject({ deferred: 1, agentFailures: 2 });
    expect(report.cost).toMatchObject({ writerLocalEstimateUsd: 1.5, agentsProviderReportedUsd: 0.75 });
    const text = renderMarkdown(report);
    expect(text).toContain("agent failures");
    expect(text).toContain("Writer, local estimate by Tirion: $1.5000");
    expect(text).toContain("Triager and Auditor, provider-reported: $0.7500");
  });
});

describe("provider facts", () => {
  it("separates the agent's own call failures from setup problems", () => {
    expect(isAgentCallFailure(new ClaudeCliError("x", "timeout"))).toBe(true);
    expect(isAgentCallFailure(new ClaudeCliError("x", "is_error"))).toBe(true);
    expect(isAgentCallFailure(new ClaudeCliError("x", "executable"))).toBe(false);
    expect(isAgentCallFailure(new Error("budget"))).toBe(false);
  });

  it("only the API route supports tools", () => {
    expect(providerSupportsTools("claude-cli")).toBe(false);
    expect(providerSupportsTools("anthropic-api")).toBe(true);
  });

  it("reads the CLI's num_turns", () => {
    const out = (turns: number) => JSON.stringify({ is_error: false, num_turns: turns, structured_output: { final: 1 } });
    expect(parseCliOutput(out(EXPECTED_CLI_TURNS)).numTurns).toBe(EXPECTED_CLI_TURNS);
    expect(parseCliOutput(JSON.stringify({ is_error: false })).numTurns).toBeNull();
  });
});
