import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableProvider, reconcileModelCalls } from "../../src/agents/durable-provider.js";
import type { CostRecord } from "../../src/contracts.js";
import { CostLedger } from "../../src/cost/ledger.js";
import { main } from "../../src/pipeline/crew-cli.js";
import { CostRecorder } from "../../src/pipeline/costs.js";
import { readBaselineFile } from "../../src/pipeline/baseline-step.js";
import { createTestCommit } from "../../src/pipeline/git.js";
import { extractMethodSource } from "../../src/pipeline/method-source.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { applyFilters, buildPlan } from "../../src/pipeline/plan.js";
import { computeReport, divide, median, renderMarkdown } from "../../src/pipeline/report.js";
import { git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";
import { reportXml } from "../pit/fixtures.js";
import { baselineXml, makeHarness } from "./harness.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let dir: string;
beforeEach(() => {
  dir = makeTempDir("pipeline-unit");
});
afterEach(() => removeDir(dir));

function request(text: string): ModelRequest {
  return {
    agent: { id: "triager", name: "T", instructions: "x", model: "m", tools: [] },
    messages: [{ role: "user", content: text, createdAt: new Date().toISOString() }],
    tools: [],
    modalities: ["text"],
    metadata: { item: "wi_1" },
  } as unknown as ModelRequest;
}

describe("durable provider", () => {
  function setup(): { store: OutcomesStore; costs: CostRecorder; ledger: CostLedger; log: string[]; calls: { n: number }; provider: ModelProvider; fail: { on: boolean } } {
    const store = OutcomesStore.open(join(dir, "o.sqlite"));
    const ledger = CostLedger.open(join(dir, "c.sqlite"), { limitUsd: 10 });
    const costs = new CostRecorder(ledger, store, () => undefined);
    const log: string[] = [];
    const calls = { n: 0 };
    const fail = { on: false };
    const provider = createDurableProvider({
      createInner: (hooks) => ({
        id: "m",
        supports: ["text"],
        billing: "free",
        async generate(): Promise<ModelResponse> {
          calls.n += 1;
          const callId = `c${calls.n}`;
          hooks.reserve(callId, 1);
          const record: CostRecord = {
            callId, agent: "triager", item: "wi_1", provider: "claude-cli", configuredModel: "m", servedModels: ["m"], sessionId: null,
            inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, costUsd: 0.25, costSource: "provider_reported",
            startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", outcome: "ok",
          };
          if (fail.on) {
            hooks.onCost({ ...record, outcome: "error" });
            throw new Error("boom");
          }
          hooks.onCost(record);
          return { content: `answer ${calls.n}`, metadata: { servedModels: ["m"] } };
        },
      }),
      store,
      costs,
      log: (event) => log.push(event),
    });
    return { store, costs, ledger, log, calls, provider, fail };
  }

  it("returns the stored response of an identical call and pays once", async () => {
    const s = setup();
    const first = await s.provider.generate(request("same question"));
    const second = await s.provider.generate(request("same question"));
    const third = await s.provider.generate(request("another question"));
    expect(second.content).toBe(first.content);
    expect(third.content).toBe("answer 2");
    expect(s.calls.n).toBe(2);
    expect(s.log.filter((e) => e === "model.reused")).toHaveLength(1);
    expect(s.log).toEqual(expect.arrayContaining(["model.started", "model.completed"]));
    expect(s.ledger.summary().totalKnownUsd).toBeCloseTo(0.5);
    s.store.close();
    s.ledger.close();
  });

  it("does not reuse a failed call and still records its cost", async () => {
    const s = setup();
    s.fail.on = true;
    await expect(s.provider.generate(request("q"))).rejects.toThrow("boom");
    s.fail.on = false;
    const ok = await s.provider.generate(request("q"));
    expect(ok.content).toBe("answer 2");
    expect(s.ledger.summary().totalKnownUsd).toBeCloseTo(0.5);
    s.store.close();
    s.ledger.close();
  });

  it("treats a call left started as unknown: keeps its reservation as charged, then allows one new call", async () => {
    const s = setup();
    const key = "dead";
    const row = s.store.begin(key, { agent: "triager", item: "wi_1", model: "m" });
    s.costs.reserve("dead-call", 2, "triager", "wi_1");
    s.store.attachCall(row, "dead-call");
    reconcileModelCalls(s.store, s.costs, (event) => s.log.push(event));
    expect(s.log).toContain("model.outcome_unknown");
    const summary = s.ledger.summary();
    expect(summary.unknownCount).toBe(1);
    expect(summary.spentUsd).toBeCloseTo(2);
    expect(summary.reservedUsd).toBe(0);
    await s.provider.generate(request("fresh"));
    expect(s.calls.n).toBe(1);
    s.store.close();
    s.ledger.close();
  });

  it("settles a stored response whose cost was never settled", async () => {
    const s = setup();
    const row = s.store.begin("k", { agent: "triager", item: "wi_1", model: "m" });
    s.costs.reserve("c-orphan", 1, "triager", "wi_1");
    s.store.attachCall(row, "c-orphan");
    const cost: CostRecord = {
      callId: "c-orphan", agent: "triager", item: "wi_1", provider: "claude-cli", configuredModel: "m", servedModels: [], sessionId: null,
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: 0.3, costSource: "provider_reported",
      startedAt: "a", finishedAt: "b", outcome: "ok",
    };
    s.store.complete(row, { content: "x" }, cost);
    reconcileModelCalls(s.store, s.costs, (event) => s.log.push(event));
    expect(s.log).toContain("model.cost_settled");
    expect(s.ledger.summary().totalKnownUsd).toBeCloseTo(0.3);
    s.store.close();
    s.ledger.close();
  });
});

describe("deterministic commits", () => {
  it("gives the same commit id for the same content and parent, and a different one for other content", async () => {
    const repo = join(dir, "repo");
    const base = makeRepo(repo);
    const hooks = join(dir, "hooks");
    const make = (content: string) =>
      createTestCommit({ repo, hooksDir: hooks, scratchDir: join(dir, "scratch"), baseCommit: base, parentCommit: base, testPath: "src/test/java/a/ATest.java", content });
    const one = await make("class ATest {}\n");
    const two = await make("class ATest {}\n");
    const other = await make("class ATest { }\n");
    expect(two.commit).toBe(one.commit);
    expect(other.commit).not.toBe(one.commit);
    expect(git(repo, ["log", "-1", "--format=%an|%ae|%cn|%ce", one.commit])).toBe("Graveyard Shift|graveyard@example.invalid|Graveyard Shift|graveyard@example.invalid");
    expect(git(repo, ["log", "-1", "--format=%cI", one.commit])).toBe(git(repo, ["log", "-1", "--format=%cI", base]));
    expect(git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", one.commit])).toBe("src/test/java/a/ATest.java");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(dir, "scratch", "index.tmp"))).toBe(false);
  });
});

describe("report arithmetic", () => {
  it("reports division by zero as undefined", () => {
    const report = computeReport({ campaign: "c", items: [], mutations: [], acceptedTests: [], costsByAgent: {}, stageTotals: {}, openClusters: 0, budget: null });
    expect(report.seconds).toEqual({ mean: "undefined", median: "undefined" });
    expect(report.cost.perAcceptedCluster).toBe("undefined");
    expect(report.cost.perAttemptedCluster).toBe("undefined");
    expect(report.cost.perVerifiedMutation).toBe("undefined");
    expect(renderMarkdown(report)).toContain("per accepted cluster: undefined");
    expect(divide(1, 0)).toBe("undefined");
  });

  it("computes counts, costs and shares", () => {
    const item = (id: string, disposition: "accepted" | "rejected" | "already_killed" | "held_unsupported", seconds: number) => ({
      itemId: id, clusterId: id, className: "C", disposition, reasons: [], rounds: 1, commit: null, startedAt: null, finishedAt: "t", seconds, stageSeconds: {}, costs: {},
    });
    const mutation = (key: string, state: "killed" | "open") => ({ key, clusterId: "x", className: "C", method: "m", line: 1, mutator: "M", state, itemId: null, test: null, commit: null, opinion: null });
    const report = computeReport({
      campaign: "c",
      items: [item("a", "accepted", 10), item("b", "rejected", 30), item("c", "already_killed", 0), item("d", "held_unsupported", 20)],
      mutations: [mutation("1", "killed"), mutation("2", "killed"), mutation("3", "open")],
      acceptedTests: [{ itemId: "a", className: "C", commit: "x", testPath: "p", contentSha256: "s", seq: 1 }],
      costsByAgent: { writer: { calls: 2, knownUsd: 1, unknownCalls: 1, chargedUsd: 3 }, triager: { calls: 1, knownUsd: 1, unknownCalls: 0, chargedUsd: 1 } },
      stageTotals: { write_verify: 75, triage: 25 },
      openClusters: 4,
      budget: null,
    });
    expect(report.clusters).toMatchObject({ attempted: 3, accepted: 1, held: 1, rejected: 1, alreadyKilled: 1, remainingOpen: 4 });
    expect(report.mutations.distinctKilled).toBe(2);
    expect(report.seconds).toEqual({ mean: 20, median: 20 });
    expect(report.cost).toMatchObject({ totalChargedUsd: 4, totalKnownUsd: 2, unknownCostCalls: 1, perAttemptedCluster: 4 / 3, perAcceptedCluster: 4, perVerifiedMutation: 2 });
    expect(report.stageTimeShares).toEqual({ triage: 0.25, write_verify: 0.75 });
    expect(median([1, 5, 3, 7])).toBe(4);
  });
});

describe("the work plan", () => {
  it("orders SURVIVED before NO_COVERAGE, keeps ids stable and filters", () => {
    const plan = buildPlan(baselineXml(), "camp", { classes: [] });
    expect(plan.all.map((c) => `${c.cluster.method}:${c.cluster.mutations[0]?.baselineStatus}:${c.cluster.mutations.length}`)).toEqual([
      "isValid:SURVIVED:1",
      "validate:SURVIVED:2",
      "validate:NO_COVERAGE:1",
    ]);
    expect(buildPlan(baselineXml(), "camp", { classes: [] }).all.map((c) => c.itemId)).toEqual(plan.all.map((c) => c.itemId));
    expect(plan.all[0]?.cluster.mutations[0]?.indexes).toEqual([5]);
    expect(applyFilters(plan.all, { classes: ["ISBNValidator"], limit: 2 })).toHaveLength(2);
    expect(applyFilters(plan.all, { classes: ["Other"] })).toHaveLength(0);
    const id = plan.all[1]?.cluster.id;
    expect(applyFilters(plan.all, { classes: [], cluster: id }).map((c) => c.cluster.id)).toEqual([id]);
    // The harness report carries partial='true', as every PIT 1.31 report does, and still plans.
    expect(baselineXml()).toContain("partial='true'");
    expect(() => buildPlan(baselineXml().replace("status='KILLED'", "status='NOT_STARTED'"), "camp", { classes: [] })).toThrow("incomplete");
    expect(() => buildPlan(reportXml([]), "camp", { classes: [] })).toThrow("no mutations");
  });

  it("reads a baseline from a file, a directory holding mutations.xml, or one holding pit/mutations.xml", () => {
    writeFileSync(join(dir, "flat.xml"), "flat");
    mkdirSync(join(dir, "direct"));
    writeFileSync(join(dir, "direct", "mutations.xml"), "direct");
    mkdirSync(join(dir, "nested", "pit"), { recursive: true });
    writeFileSync(join(dir, "nested", "pit", "mutations.xml"), "nested");
    mkdirSync(join(dir, "empty"));
    expect(readBaselineFile(dir, "flat.xml")).toBe("flat");
    expect(readBaselineFile(dir, "direct")).toBe("direct");
    expect(readBaselineFile(dir, "nested")).toBe("nested");
    expect(() => readBaselineFile(dir, "empty")).toThrow(/no mutations\.xml/);
  });
});

describe("method source", () => {
  it("finds the method that encloses the mutated lines, with line numbers", () => {
    const source = ["class A {", "  int f(int x) {", "    return x + 1;", "  }", "  int g() {", '    String s = "}";', "    return 2;", "  }", "}"].join("\n");
    const text = extractMethodSource(source, "g", "p.A", [7]);
    expect(text).toContain("5:   int g() {");
    expect(text).toContain("7:     return 2;");
    expect(text).not.toContain("return x + 1");
  });
});

describe("crew CLI", () => {
  it("reports and shows status from a finished state directory", async () => {
    const h = makeHarness(dir);
    await h.run({ limit: 1 });
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t) };
    const env = { ...process.env, GRAVEYARD_WORK_ROOT: dir };
    expect(await main(["report", "--state", "state", "--format", "json"], io, env)).toBe(0);
    const report = JSON.parse(out.join("")) as { clusters: { accepted: number }; testsAccepted: number };
    expect(report.clusters.accepted).toBe(1);
    expect(report.testsAccepted).toBe(1);
    expect(existsSync(join(dir, "state", "report.md"))).toBe(true);
    expect(readFileSync(join(dir, "state", "report.md"), "utf8")).toContain("# Graveyard Shift report");
    out.length = 0;
    expect(await main(["status", "--state", "state"], io, env)).toBe(0);
    expect(out.join("")).toContain("accepted");
    out.length = 0;
    expect(await main(["report", "--state", "../outside"], io, env)).toBe(2);
    expect(await main(["run", "--campaign", "x"], io, env)).toBe(2);
    writeFileSync(join(dir, "unused.txt"), "");
  });
});
