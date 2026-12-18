import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WRITER_ROUND_USD, worstCaseItemUsd } from "../../src/pipeline/crew.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { buildPlan } from "../../src/pipeline/plan.js";
import { workItemId } from "../../src/store/ids.js";
import { git, makeTempDir, removeDir } from "../helpers/fixture.js";
import { baselineXml, CONTENT_A, CONTENT_B, keyOfIndex, makeHarness, type Harness, type HarnessConfig } from "./harness.js";

// Every run makes real git worktrees and plumbing commits.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let root: string;
let h: Harness;

beforeEach(() => {
  root = makeTempDir("crew");
});
afterEach(() => removeDir(root));

function setup(over: Partial<HarnessConfig> = {}): Harness {
  h = makeHarness(root, over);
  return h;
}

function clusters(): ReturnType<typeof buildPlan>["all"] {
  return buildPlan(baselineXml(), "camp1", { classes: [] }).all;
}

function store(): OutcomesStore {
  return OutcomesStore.open(join(h.stateDir, "ledger.sqlite"));
}

function eventNames(): string[] {
  return h.events().map((e) => e.event);
}

describe("the full accept path", () => {
  it("accepts a test: commit, ref, certificate, kills counted once, logs and live view", async () => {
    setup();
    const first = clusters()[0];
    expect(first?.cluster.method).toBe("isValid");
    const run = await h.run({ limit: 1 });
    expect(run.summary.outcomes.map((o) => o.outcome)).toEqual(["completed"]);

    const s = store();
    try {
      const item = s.item(workItemId("camp1", first?.cluster.id ?? ""));
      expect(item?.disposition, JSON.stringify(item?.reasons)).toBe("accepted");
      expect(item?.rounds).toBe(1);
      const commit = item?.commit ?? "";
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
      // The commit holds only the test file on top of the base commit; nothing was pushed or checked out.
      expect(git(h.repo, ["rev-parse", `${commit}^`])).toBe(h.baseCommit);
      expect(git(h.repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit])).toBe("src/test/java/org/apache/commons/validator/routines/ISBNValidatorGraveyardTest.java");
      expect(git(h.repo, ["log", "-1", "--format=%an <%ae>", commit])).toBe("Graveyard Shift <graveyard@example.invalid>");
      expect(git(h.repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/graveyard/"])).toMatch(new RegExp(`^refs/heads/graveyard/camp1/ISBNValidator-[0-9a-f]{8} ${commit}$`));
      expect(git(h.repo, ["status", "--porcelain"])).toBe("");
      // Kills of another cluster's survivor in the same class are recorded for this item.
      const killed = s.mutations("camp1").filter((m) => m.state === "killed");
      expect(killed.map((m) => m.key).sort()).toEqual([keyOfIndex(5), keyOfIndex(1)].sort());
      expect(killed.every((m) => m.itemId === item?.itemId && m.commit === commit)).toBe(true);
      expect(s.acceptedTests("camp1")).toHaveLength(1);
      // Certificate, provisional, SonarQube unavailable.
      const certDir = join(h.stateDir, "certificates", item?.itemId ?? "");
      const cert = JSON.parse(readFileSync(join(certDir, "certificate.json"), "utf8")) as { provisional: boolean; external: { state: string }; body: { target: { finalCandidateCommit: string } } };
      expect(cert.provisional).toBe(true);
      expect(cert.external.state).toBe("unavailable");
      expect(cert.body.target.finalCandidateCommit).toBe(commit);
      // The other survivor of the class that the same test killed is stated in the certificate too.
      const body = (cert as unknown as { body: { claimed: { key: string }[]; additionalKills: { key: string; after: string }[]; nonKillingTests: string[] } }).body;
      expect(body.claimed.map((m) => m.key)).toEqual([keyOfIndex(5)]);
      expect(body.additionalKills.map((m) => [m.key, m.after])).toEqual([[keyOfIndex(1), "KILLED"]]);
      expect(Array.isArray(body.nonKillingTests)).toBe(true);
      expect(existsSync(join(certDir, "certificate.md"))).toBe(true);
    } finally {
      s.close();
    }
    expect(h.calls).toMatchObject({ triager: 1, auditor: 1, writer: 1 });

    const names = eventNames();
    for (const wanted of [
      "scout.selected",
      "triage.completed",
      "writer.started",
      "writer.tool",
      "writer.completed",
      "verify.phase",
      "mutation.result",
      "audit.assertion",
      "audit.completed",
      "certificate.created",
      "item.disposition",
      "cost.recorded",
      "route.chosen",
    ]) {
      expect(names, wanted).toContain(wanted);
    }
    expect(names).not.toContain("item.failed");
    // The live view shows the same events, the Java code and one PASS or FAIL line per rule.
    const view = h.printed.join("\n");
    expect(view).toMatch(/^\d\d:\d\d:\d\d\.\d{3}Z {2}scout/m);
    expect(view).toContain("class ISBNValidatorGraveyardTest");
    // The Writer's file is shown once, without the license header, with its real line numbers.
    expect(view.match(/class ISBNValidatorGraveyardTest/g)).toHaveLength(1);
    expect(view).not.toMatch(/Licensed to the Apache Software Foundation/);
    expect(h.printed.filter((l) => l.startsWith("-----") && l.includes("ISBNValidatorGraveyardTest.java"))).toHaveLength(1);
    expect(h.printed.filter((l) => l.startsWith("[PASS]")).length).toBeGreaterThanOrEqual(5);
    expect(h.printed.some((l) => l.startsWith("[FAIL]"))).toBe(false);
  });

  it("skips a cluster whose mutations an accepted test already killed, without a paid call", async () => {
    setup({ kills: [[5, 1, 3]] });
    const run = await h.run({ limit: 2 });
    expect(run.summary.outcomes).toHaveLength(2);
    const second = clusters()[1];
    const s = store();
    try {
      const item = s.item(workItemId("camp1", second?.cluster.id ?? ""));
      expect(item?.disposition).toBe("already_killed");
      expect(item?.rounds).toBe(0);
      expect(s.acceptedTests("camp1")).toHaveLength(1);
    } finally {
      s.close();
    }
    // One cluster went through the crew; the other made no model call and started no Writer.
    expect(h.calls).toMatchObject({ triager: 1, auditor: 1, writer: 1 });
    expect(h.events().filter((e) => e.event === "route.chosen" && e.to === "record" && String(e.reason).includes("already killed"))).toHaveLength(1);
  });

  it("builds the next test of a class on the previous accepted commit and counts a kill once", async () => {
    setup({ kills: [[5, 1], [5, 1, 3]], contents: [CONTENT_A, CONTENT_B] });
    await h.run({ limit: 2 });
    const s = store();
    try {
      const accepted = s.acceptedTests("camp1");
      expect(accepted).toHaveLength(2);
      expect(git(h.repo, ["rev-parse", `${accepted[1]?.commit ?? ""}^`])).toBe(accepted[0]?.commit);
      const killed = s.mutations("camp1").filter((m) => m.state === "killed");
      expect(killed).toHaveLength(3);
      expect(killed.find((m) => m.key === keyOfIndex(3))?.itemId).toBe(accepted[1]?.itemId);
      expect(killed.find((m) => m.key === keyOfIndex(5))?.itemId).toBe(accepted[0]?.itemId);
    } finally {
      s.close();
    }
    // The second Writer started from the first accepted test.
    expect(h.calls.prompts[1]).toContain("The file already holds accepted tests");
    expect(h.calls.prompts[0]).toContain("The file does not exist yet");
  });
});

describe("decisions that end an item without a test", () => {
  it("defers when the Triager finds no documented contract: no Writer, no Auditor", async () => {
    setup({ triage: "defer" });
    await h.run({ limit: 1 });
    const s = store();
    try {
      const item = s.items("camp1")[0];
      expect(item?.disposition).toBe("deferred");
      expect(item?.reasons.join(" ")).toContain("documented contract");
      expect(s.mutations("camp1").filter((m) => m.state === "unresolved")).toHaveLength(1);
    } finally {
      s.close();
    }
    expect(h.calls).toMatchObject({ triager: 1, auditor: 0, writer: 0 });
  });

  it("records an agent failure, not a deferral, for an answer that stays unreadable", async () => {
    setup({ triage: "garbage" });
    await h.run({ limit: 1 });
    const s = store();
    try {
      expect(s.items("camp1")[0]?.disposition).toBe("agent_failure");
    } finally {
      s.close();
    }
    expect(h.calls.writer).toBe(0);
  });

  it("holds a test whose expectations the sources do not support: no commit, no ref", async () => {
    setup({ audit: "UNSUPPORTED" });
    await h.run({ limit: 1 });
    const s = store();
    try {
      const item = s.items("camp1")[0];
      expect(item?.disposition).toBe("held_unsupported");
      expect(item?.commit).toBeNull();
      expect(s.acceptedTests("camp1")).toHaveLength(0);
      expect(s.mutations("camp1").filter((m) => m.state === "killed")).toHaveLength(0);
    } finally {
      s.close();
    }
    expect(git(h.repo, ["for-each-ref", "refs/heads/graveyard/"])).toBe("");
    expect(existsSync(join(h.stateDir, "certificates"))).toBe(false);
  });

  it("records a contradiction as a suspected bug", async () => {
    setup({ audit: "CONTRADICTS" });
    await h.run({ limit: 1 });
    const s = store();
    try {
      expect(s.items("camp1")[0]?.disposition).toBe("suspected_bug");
    } finally {
      s.close();
    }
    expect(git(h.repo, ["for-each-ref", "refs/heads/graveyard/"])).toBe("");
  });

  it("records an uncertain audit as uncertain", async () => {
    setup({ audit: "UNCERTAIN" });
    await h.run({ limit: 1 });
    const s = store();
    try {
      expect(s.items("camp1")[0]?.disposition).toBe("uncertain");
    } finally {
      s.close();
    }
  });

  it("refuses to audit with the Writer's own model: uncertain, and no paid audit call", async () => {
    setup({ auditorModel: "writer-model" });
    await h.run({ limit: 1, env: { ...process.env, TRIAGER_MODEL: "triager-x", AUDITOR_MODEL: "writer-model" } });
    const s = store();
    try {
      const item = s.items("camp1")[0];
      expect(item?.disposition).toBe("uncertain");
      expect(item?.reasons.join(" ")).toContain("also used by the Writer");
    } finally {
      s.close();
    }
    expect(h.calls.auditor).toBe(0);
  });

  it("rejects after three failed rounds and tells the Writer why", async () => {
    setup({ kills: [[]] });
    await h.run({ limit: 1 });
    const s = store();
    try {
      const item = s.items("camp1")[0];
      expect(item?.disposition).toBe("rejected");
      expect(item?.rounds).toBe(3);
      expect(s.mutations("camp1").filter((m) => m.state === "killed")).toHaveLength(0);
    } finally {
      s.close();
    }
    expect(h.calls).toMatchObject({ writer: 3, auditor: 0 });
    expect(h.calls.prompts[1]).toContain("Why the previous attempt was rejected");
    expect(h.calls.prompts[1]).toContain("kills none of the cluster's mutations");
    expect(h.printed.some((l) => l.startsWith("[FAIL]"))).toBe(true);
  });

  it("gives round 3 the labelled reasons of round 1 and round 2, in order", async () => {
    setup({ kills: [[]] });
    await h.run({ limit: 1 });
    const third = h.calls.prompts[2] ?? "";
    const first = third.indexOf("Round 1 (");
    const second = third.indexOf("Round 2 (");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(third).not.toContain("Round 3 (");
    expect(h.calls.prompts[1]).toContain("Round 1 (");
    expect(h.calls.prompts[1]).not.toContain("Round 2 (");
  });
});

describe("infrastructure errors are not rejections", () => {
  it("records the error, keeps the mutations open, and finishes the item on the next run without a second Writer", async () => {
    setup();
    h.cfg.infrastructure = { phase: "suite", on: true };
    const first = await h.run({ limit: 1 });
    expect(first.summary.outcomes[0]?.outcome).toBe("failed");
    let s = store();
    try {
      const item = s.items("camp1")[0];
      expect(item?.disposition).toBe("infrastructure_error");
      expect(item?.reasons.join(" ")).toContain("docker");
      expect(s.mutations("camp1").every((m) => m.state === "open" || m.state === "suspected_equivalent")).toBe(true);
    } finally {
      s.close();
    }
    expect(h.calls.writer).toBe(1);
    expect(h.printed.some((l) => l.includes("rejected at stage"))).toBe(false);

    h.cfg.infrastructure = { phase: null, on: false };
    const second = await h.run({ limit: 1 });
    expect(second.summary.outcomes[0]?.outcome).toBe("completed");
    s = store();
    try {
      expect(s.items("camp1")[0]?.disposition).toBe("accepted");
    } finally {
      s.close();
    }
    // The finished Writer round and the finished original phase were reused.
    expect(h.calls).toMatchObject({ writer: 1, triager: 1, auditor: 1 });
    expect(h.calls.phases["original"]).toBe(1);
  });
});

describe("the budget", () => {
  it("takes no new item when the remaining budget is below the worst case of one item", async () => {
    setup();
    // Worst case of one item with the default caps and no Triager tools: (1 + 1 correction) * 0.25 + 0.75 + 3 * 0.5 = 2.75 USD.
    expect(worstCaseItemUsd({ triageCallUsd: 0.25, auditCallUsd: 0.75, writerRoundUsd: DEFAULT_WRITER_ROUND_USD, maxRounds: 3 })).toBe(2.75);
    const run = await h.run({ limitUsd: 2.7 });
    expect(run.summary.outcomes).toHaveLength(0);
    expect(eventNames()).toContain("campaign.stopped");
    expect(h.calls).toMatchObject({ triager: 0, writer: 0, auditor: 0 });
    expect(run.report.clusters.remainingOpen).toBe(3);
  });

  it("stops after the item that used the budget down", async () => {
    // Worst case of one item is 2.75 USD; the item costs 0.32 USD, which leaves less than that.
    setup();
    const run = await h.run({ limitUsd: 2.9 });
    expect(run.summary.outcomes).toHaveLength(1);
    expect(h.events().filter((e) => e.event === "campaign.stopped")).toHaveLength(1);
    expect(run.report.cost.totalChargedUsd).toBeGreaterThan(0);
  });

  it("computes the worst case from the separate caps and rejects a cap that is not positive", async () => {
    expect(worstCaseItemUsd({ triageCallUsd: 0.5, auditCallUsd: 1, writerRoundUsd: 2, maxRounds: 2 })).toBe(2 * 0.5 + 1 + 2 * 2);
    expect(worstCaseItemUsd({ triageCallUsd: 0.5, auditCallUsd: 1, writerRoundUsd: 2, maxRounds: 2, triagerTools: true })).toBe(9 * 0.5 + 1 + 2 * 2);
    setup();
    await expect(h.run({ triageCallUsd: 0 })).rejects.toThrow(/--triage-call-usd must be a positive number/);
    await expect(h.run({ auditCallUsd: -1 })).rejects.toThrow(/--audit-call-usd/);
    await expect(h.run({ writerRoundUsd: Number.NaN })).rejects.toThrow(/--writer-round-usd/);
    // Larger caps raise the worst case: 2 * 1 + 1 + 3 * 1 = 6 USD does not fit in 5.
    const run = await h.run({ limitUsd: 5, triageCallUsd: 1, auditCallUsd: 1, writerRoundUsd: 1 });
    expect(run.summary.outcomes).toHaveLength(0);
    const planned = h.events().find((e) => e.event === "plan.built");
    expect(planned?.worst_case_item_usd).toBe(6);
  });
});
