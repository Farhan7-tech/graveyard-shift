import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { git, makeTempDir, removeDir } from "../helpers/fixture.js";
import { Crash, makeHarness, type Harness, type HarnessConfig } from "./harness.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let root: string;
let h: Harness;

beforeEach(() => {
  root = makeTempDir("crew-recovery");
});
afterEach(() => removeDir(root));

function crashAtHold(hold: string, baseline = "baseline.xml"): Promise<unknown> {
  return h
    .run({
      limit: 1,
      baseline,
      hold,
      holdAction: () => {
        throw new Crash(`simulated crash at ${hold}`);
      },
    })
    .catch((error: unknown) => error);
}

function names(): string[] {
  return h.events().map((e) => e.event);
}

async function finish(): Promise<void> {
  const run = await h.run({ limit: 1 });
  const failures = h.events().filter((e) => e.event === "step.failed").map((e) => String(e["error"]));
  expect(run.summary.outcomes[0]?.outcome, JSON.stringify(failures)).toBe("completed");
  const s = OutcomesStore.open(join(h.stateDir, "ledger.sqlite"));
  try {
    const item = s.items("camp1")[0];
    expect(item?.disposition, JSON.stringify(item?.reasons)).toBe("accepted");
    expect(git(h.repo, ["rev-parse", `refs/heads/graveyard/camp1/ISBNValidator-${(item?.itemId ?? "").slice(3, 11)}`])).toBe(item?.commit);
  } finally {
    s.close();
  }
}

function setup(over: Partial<HarnessConfig> = {}): void {
  h = makeHarness(root, over);
}

describe("no repeated paid call after a simulated crash", () => {
  it("after the Triager answered (before the checkpoint)", async () => {
    setup({ crashAfterEvent: { event: "model.completed", agent: "triager" } });
    const first = await h.run({ limit: 1 });
    expect(first.summary.outcomes[0]?.outcome).toBe("failed");
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(names()).toContain("model.reused");
  });

  it("when the Writer round starts, before Tirion ran: one new attempt, the old reservation stays charged", async () => {
    setup({ crashAfterEvent: { event: "round 1 started" } });
    await h.run({ limit: 1 });
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(names()).toContain("writer.outcome_unknown");
    const report = (await h.run({ limit: 1 })).report;
    expect(report.cost.unknownCostCalls).toBeGreaterThanOrEqual(1);
  });

  it("after Tirion finished but before our ledger knew: the finished round is adopted", async () => {
    setup();
    await crashAtHold("writer:after-effect");
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(names()).toContain("writer.adopted");
    expect(names()).not.toContain("writer.outcome_unknown");
  });

  it("waits for a Tirion child that is still alive, then adopts its result", async () => {
    setup();
    await crashAtHold("writer:after-effect");
    let alive = 3;
    const run = await h.run({
      limit: 1,
      isProcessAlive: () => alive-- > 0,
    });
    expect(run.summary.outcomes[0]?.outcome).toBe("completed");
    expect(h.calls.writer).toBe(1);
  });

  it("during verification, after a container phase", async () => {
    setup();
    await crashAtHold("verify:after-effect");
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
  });

  it("after the Auditor answered", async () => {
    setup({ crashAfterEvent: { event: "model.completed", agent: "auditor" } });
    await h.run({ limit: 1 });
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(names()).toContain("model.reused");
  });

  it("before certification's effect", async () => {
    setup();
    await crashAtHold("certify:before-effect");
    await finish();
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(h.events().filter((e) => e.event === "effect.created")).toHaveLength(1);
  });

  it("after certification's effect: the ref is reused and the commit id is the same", async () => {
    setup();
    await crashAtHold("certify:after-effect");
    const refs = git(h.repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/graveyard/"]);
    expect(refs).not.toBe("");
    await finish();
    expect(git(h.repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/graveyard/"])).toBe(refs);
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
    expect(names()).toContain("effect.reused");
  });

  it("after the fresh baseline container finished", async () => {
    setup();
    const error = await crashAtHold("baseline:after-effect", "fresh");
    expect(error).toBeInstanceOf(Crash);
    expect(h.calls.phases["baseline"]).toBe(1);
    await h.run({ limit: 1, baseline: "fresh" });
    // The finished container run is adopted after the kill, not repeated.
    expect(h.calls.phases["baseline"]).toBe(1);
    expect(names()).toContain("attempt.recovered");
    // A third start reuses the finished baseline.
    await h.run({ limit: 1, baseline: "fresh" });
    expect(h.calls.phases["baseline"]).toBe(1);
    expect(h.calls).toMatchObject({ triager: 1, writer: 1, auditor: 1 });
  });
});
