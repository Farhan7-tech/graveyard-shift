import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlLog } from "../src/log/jsonl.js";
import { LiveLog, describeRecord, utcClock } from "../scripts/lib/live-log.js";
import { makeTempDir, removeDir } from "./helpers/fixture.js";

describe("live drill log", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("live-log");
  });
  afterEach(() => {
    removeDir(dir);
  });

  it("prints each shown record once, for the campaign and the watched item only, with the record's own UTC time", () => {
    const stamps = [
      "2026-12-17T15:44:30.123Z",
      "2026-12-17T15:44:30.200Z",
      "2026-12-17T15:44:30.300Z",
      "2026-12-17T15:44:30.400Z",
      "2026-12-17T15:44:30.500Z",
    ];
    let next = 0;
    const log = new JsonlLog(join(dir, "run.jsonl"), { runId: "r1", campaign: "c", now: () => new Date(stamps[next++] ?? stamps[0] ?? "") });
    const lines: string[] = [];
    const live = new LiveLog(dir, "item-b", (line) => lines.push(line), "");

    log.append("campaign.started", { pid: 42 });
    log.append("step.executed", { step: "select", attempt: 1 }, "item-a");
    log.append("step.executed", { step: "verify", attempt: 1 }, "item-b");
    log.append("item.enqueued", { key: "x" }, "item-b");
    live.flush();
    live.flush();
    expect(lines).toEqual(["15:44:30.123Z  campaign.started pid 42", "15:44:30.300Z  step.executed step verify attempt 1"]);

    log.append("checkpoint.saved", { step: "verify" }, "item-b");
    live.note("SIGKILL sent to coordinator pid 7");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe("15:44:30.500Z  checkpoint.saved step verify");
    expect(lines[3]).toMatch(/^\d\d:\d\d:\d\d\.\d{3}Z {2}SIGKILL sent to coordinator pid 7$/);
    log.close();
  });

  it("prints records appended between polls once each", () => {
    const lines: string[] = [];
    const live = new LiveLog(dir, "item-b", (line) => lines.push(line), "");
    const log = new JsonlLog(join(dir, "run.jsonl"), { runId: "r1", campaign: "c", now: () => new Date("2026-12-17T10:00:00.000Z") });
    log.append("drill.hold", { step: "verify", point: "running" }, "item-b");
    live.flush();
    log.append("item.completed", { key: "item-2" }, "item-b");
    live.flush();
    live.flush();
    expect(lines).toEqual(["10:00:00.000Z  drill.hold step verify point running", "10:00:00.000Z  item.completed item-2"]);
    log.close();
  });

  it("leaves no polling timer after stop", () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const live = new LiveLog(dir, "item-b", () => undefined);
    live.start(10);
    live.stop();
    expect(process.getActiveResourcesInfo().filter((name) => name === "Timeout").length).toBeLessThanOrEqual(before);
  });

  it("describes the shown events and ignores the others", () => {
    const base = { ts: "2026-12-17T01:02:03.004Z", run_id: "r", campaign: "c" };
    expect(describeRecord({ ...base, event: "item.resumed", key: "item-2", phase: "step", superstep: 2 })).toBe(
      "01:02:03.004Z  item.resumed item-2 from step (superstep 2)",
    );
    expect(describeRecord({ ...base, event: "effect.created", ref: "refs/graveyard/x" })).toBe("01:02:03.004Z  effect.created refs/graveyard/x");
    expect(describeRecord({ ...base, event: "campaign.finished", counts: { completed: 3 } })).toBe(
      '01:02:03.004Z  campaign.finished {"completed":3}',
    );
    expect(describeRecord({ ...base, event: "attempt.unknown", step: "verify", attempt: 1 })).toBe("01:02:03.004Z  attempt.unknown step verify attempt 1");
    expect(describeRecord({ ...base, event: "item.enqueued" })).toBeUndefined();
    expect(utcClock(new Date("2026-12-17T01:02:03.004Z"))).toBe("01:02:03.004Z");
  });
});
