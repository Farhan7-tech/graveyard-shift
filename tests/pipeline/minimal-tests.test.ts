import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCliProvider, callBudgetUsd, type CliRunner } from "../../src/agents/claude-cli-provider.js";
import type { CostRecord, VerifyVerdict } from "../../src/contracts.js";
import { afterLicenseHeader, codeBlock, describeEvent } from "../../src/pipeline/crew-log.js";
import { killingMethodName, newTestMethodNames, nonKillingTests } from "../../src/pipeline/minimal-tests.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { computeReport, renderMarkdown } from "../../src/pipeline/report.js";
import { buildPrompt } from "../../src/writer/tirion-writer.js";
import { makeCluster, makeBrief } from "../helpers/agent-fixtures.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { parseTestBrief } from "../../src/contracts.js";

const TEST_CLASS = "org.example.NewGraveyardTest";

const method = (name: string): string => `  @Test\n  void ${name}() {\n    assertTrue(true);\n  }\n`;
const file = (...names: string[]): string =>
  `package org.example;\n\nimport org.junit.jupiter.api.Test;\nimport static org.junit.jupiter.api.Assertions.assertTrue;\n\nclass NewGraveyardTest {\n${names.map(method).join("\n")}}\n`;

function verdict(kills: Array<{ key: string; killingTests: string[]; killedByNewTest?: boolean }>): VerifyVerdict {
  return {
    passed: true,
    stage: "complete",
    reasons: [],
    policyFindings: [],
    runs: [],
    suite: null,
    mutations: kills.map((k) => ({ key: k.key, before: "SURVIVED", after: "KILLED", killingTests: k.killingTests, killedByNewTest: k.killedByNewTest ?? true })),
    newlyKilled: kills.map((k) => k.key),
    imageDigest: "sha256:x",
    productionTreeHash: "t",
    artifacts: [],
  };
}

describe("which new test methods kill nothing new", () => {
  it("names the method in each shape PIT writes", () => {
    expect(killingMethodName(`${TEST_CLASS}.alpha(${TEST_CLASS})`, TEST_CLASS)).toBe("alpha");
    expect(killingMethodName(`${TEST_CLASS}.alpha()`, TEST_CLASS)).toBe("alpha");
    expect(killingMethodName(`[engine:junit-jupiter]/[class:${TEST_CLASS}]/[method:alpha()]`, TEST_CLASS)).toBe("alpha");
    expect(killingMethodName(`${TEST_CLASS}$Nested.alpha()`, TEST_CLASS)).toBe("alpha");
    expect(killingMethodName(TEST_CLASS, TEST_CLASS)).toBeNull();
  });

  it("lists the methods that are new in the file", () => {
    expect(newTestMethodNames({ content: file("alpha", "beta"), previousContent: null })).toEqual(["alpha", "beta"]);
    expect(newTestMethodNames({ content: file("alpha", "beta", "gamma"), previousContent: file("alpha") })).toEqual(["beta", "gamma"]);
    expect(newTestMethodNames({ content: "not java {", previousContent: null })).toEqual([]);
  });

  it("reports a new method that no newly killed mutation names, and keeps the ones that kill", () => {
    const candidate = { content: file("alpha", "beta", "gamma"), previousContent: null };
    const v = verdict([
      { key: "m1", killingTests: [`old.OtherTest.x(old.OtherTest)`, `${TEST_CLASS}.alpha(${TEST_CLASS})`] },
      { key: "m2", killingTests: [`${TEST_CLASS}.beta(${TEST_CLASS})`] },
    ]);
    expect(nonKillingTests(candidate, v, TEST_CLASS)).toEqual(["gamma"]);
  });

  it("does not count a mutation the new test did not newly kill", () => {
    const candidate = { content: file("alpha", "beta"), previousContent: null };
    const v = verdict([
      { key: "m1", killingTests: [`${TEST_CLASS}.alpha(${TEST_CLASS})`] },
      { key: "m2", killingTests: [`${TEST_CLASS}.beta(${TEST_CLASS})`], killedByNewTest: false },
    ]);
    expect(nonKillingTests(candidate, v, TEST_CLASS)).toEqual(["beta"]);
  });

  it("an old method of the file is never ballast, and a kill that cannot be traced to a method concludes nothing", () => {
    const candidate = { content: file("alpha", "beta"), previousContent: file("alpha") };
    expect(nonKillingTests(candidate, verdict([{ key: "m1", killingTests: [`${TEST_CLASS}.alpha()`] }]), TEST_CLASS)).toEqual(["beta"]);
    expect(nonKillingTests(candidate, verdict([{ key: "m1", killingTests: [TEST_CLASS] }]), TEST_CLASS)).toEqual([]);
  });

  it("is empty when every new method kills", () => {
    const v = verdict([{ key: "m1", killingTests: [`${TEST_CLASS}.alpha()`, `${TEST_CLASS}.beta()`] }]);
    expect(nonKillingTests({ content: file("alpha", "beta"), previousContent: null }, v, TEST_CLASS)).toEqual([]);
  });

  it("shows up in the live view as information", () => {
    const lines = describeEvent("verify.verdict", { round: 1, passed: true, stage: "complete", nonKillingTests: ["gamma"] });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("gamma");
    expect(lines[1]).toContain("information only");
    expect(describeEvent("verify.verdict", { round: 1, passed: true, stage: "complete", nonKillingTests: [] })).toHaveLength(1);
  });
});

describe("the report and the store", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("minimal");
  });
  afterEach(() => removeDir(dir));

  it("keeps the methods per item, repeating a record changes nothing, and an old state file has none", () => {
    const path = join(dir, "o.sqlite");
    const store = OutcomesStore.open(path);
    try {
      store.recordNonKillingTests("c", "wi_1", ["gamma"]);
      store.recordNonKillingTests("c", "wi_1", ["gamma"]);
      store.recordNonKillingTests("c", "wi_2", []);
      expect(store.nonKillingTests("c")).toEqual([{ itemId: "wi_1", tests: ["gamma"] }]);
      expect(store.nonKillingTests("other")).toEqual([]);
    } finally {
      store.close();
    }
    const reader = OutcomesStore.open(path, { readOnly: true });
    try {
      expect(reader.nonKillingTests("c")).toHaveLength(1);
    } finally {
      reader.close();
    }
  });

  it("is listed in the report as information", () => {
    const base = { campaign: "c", items: [], mutations: [], acceptedTests: [], costsByAgent: {}, stageTotals: {}, openClusters: 0, budget: null };
    expect(computeReport(base).nonKillingTests).toEqual([]);
    const report = computeReport({ ...base, nonKillingTests: [{ itemId: "wi_1", tests: ["gamma", "delta"] }] });
    expect(report.nonKillingTests).toEqual([{ itemId: "wi_1", tests: ["gamma", "delta"] }]);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("killed nothing new (information, not a rejection): 2");
    expect(markdown).toContain("wi_1: gamma, delta");
  });
});

describe("the Writer's prompt", () => {
  it("tells the Writer that every method must target a distinguishable change and no extra cases", () => {
    const cluster = makeCluster();
    const brief = parseTestBrief(makeBrief(), cluster);
    if (!brief.ok) throw new Error(brief.error);
    const prompt = buildPrompt({ cluster, brief: brief.value, testPath: "src/test/java/x/T.java", testClassName: "T", previousContent: null, feedback: [], round: 1 });
    expect(prompt).toContain("Every test method must target at least one change above that the brief assessed as distinguishable");
    expect(prompt).toContain("add no extra cases");
  });
});

describe("the live view of the Writer's file", () => {
  const header = ["/*", " * Licensed to the Apache Software Foundation (ASF) under one or more", " * contributor license agreements.", " */"];
  const body = ["package org.example;", "", "class T {}"];

  it("starts after the license header and keeps the real line numbers", () => {
    const code = [...header, "", ...body].join("\n");
    expect(afterLicenseHeader([...header, "", ...body])).toBe(5);
    const block = codeBlock("T.java", code);
    expect(block[0]).toBe("----- T.java -----");
    expect(block[1]).toBe("   6 | package org.example;");
    expect(block).toContain("   8 | class T {}");
    expect(block.join("\n")).not.toContain("Licensed");
    expect(block.at(-1)).toBe("----- end -----");
  });

  it("shows a file without a header, or with a block comment that is no license, from line 1", () => {
    expect(codeBlock("T.java", body.join("\n"))[1]).toBe("   1 | package org.example;");
    const other = ["/* helper notes */", ...body];
    expect(afterLicenseHeader(other)).toBe(0);
    expect(afterLicenseHeader(["/* never closed licensed", ...body])).toBe(0);
    expect(afterLicenseHeader([])).toBe(0);
  });
});

describe("a separate cap for each agent", () => {
  it("passes the cap of the agent that is called and reserves exactly that", async () => {
    const seen: string[] = [];
    const reserved: number[] = [];
    const costs: CostRecord[] = [];
    const runner: CliRunner = async (invocation) => {
      seen.push(invocation.args[invocation.args.indexOf("--max-budget-usd") + 1] ?? "");
      return { exitCode: 0, stderr: "", timedOut: false, failure: null, stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.01, structured_output: { final: "ok" }, modelUsage: { m: { costUSD: 0.01 } } }) };
    };
    const provider = createClaudeCliProvider({
      model: "m",
      finalSchemas: { triager: { type: "string" }, auditor: { type: "string" } },
      maxBudgetUsd: 0.75,
      agentBudgetsUsd: { triager: 0.25, auditor: 0.75 },
      item: "wi_1",
      onCost: (r) => costs.push(r),
      reserve: (_id, usd) => reserved.push(usd),
      runner,
      executable: "/fixed/claude",
    });
    const ask = (agent: string) =>
      provider.generate({ agent: { id: agent, name: agent, instructions: "x", model: "m", tools: [] }, messages: [{ role: "user", content: "q", createdAt: "t" }], tools: [], modalities: ["text"], metadata: { item: "wi_1" } } as never);
    await ask("triager");
    await ask("auditor");
    expect(seen).toEqual(["0.25", "0.75"]);
    expect(reserved).toEqual([0.25, 0.75]);
    expect(callBudgetUsd({ maxBudgetUsd: 1 }, "writer")).toBe(1);
    expect(callBudgetUsd({ maxBudgetUsd: 1, agentBudgetsUsd: { triager: 0.1 } }, "triager")).toBe(0.1);
  });

  it("treats a call that reaches its cap as an error and records its real cost", async () => {
    const costs: CostRecord[] = [];
    const runner: CliRunner = async () => ({
      exitCode: 1,
      stderr: "",
      timedOut: false,
      failure: null,
      stdout: JSON.stringify({ is_error: true, subtype: "error_max_budget_usd", result: "budget exceeded", total_cost_usd: 0.26, modelUsage: { m: { costUSD: 0.26 } } }),
    });
    const provider = createClaudeCliProvider({
      model: "m",
      finalSchemas: { triager: { type: "string" } },
      maxBudgetUsd: 0.25,
      item: "wi_1",
      onCost: (r) => costs.push(r),
      runner,
      executable: "/fixed/claude",
    });
    await expect(
      provider.generate({ agent: { id: "triager", name: "t", instructions: "x", model: "m", tools: [] }, messages: [{ role: "user", content: "q", createdAt: "t" }], tools: [], modalities: ["text"], metadata: { item: "wi_1" } } as never),
    ).rejects.toThrow(/error_max_budget_usd/);
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ outcome: "error", costUsd: 0.26, costSource: "provider_reported" });
  });

  it("refuses a cap that is not positive", () => {
    expect(() => createClaudeCliProvider({ model: "m", finalSchemas: {}, maxBudgetUsd: 1, agentBudgetsUsd: { auditor: 0 }, onCost: () => undefined })).toThrow(/positive/);
  });
});
