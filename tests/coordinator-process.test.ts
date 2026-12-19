import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { killAndConfirm, raceTimeout, spawnTracked, waitForExit } from "../scripts/lib/coordinator-process.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function startNode(script: string) {
  return spawnTracked(process.execPath, ["-e", script], REPO_ROOT, process.env);
}

function activeTimeouts(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

vi.setConfig({ testTimeout: 60_000 });

describe("coordinator process helpers leave no timers behind", () => {
  it("raceTimeout clears its timer when the promise wins", async () => {
    const before = activeTimeouts();
    await expect(raceTimeout(Promise.resolve("done"), 180_000)).resolves.toBe("done");
    expect(activeTimeouts()).toBeLessThanOrEqual(before);
  });

  it("raceTimeout still times out", async () => {
    await expect(raceTimeout(new Promise<string>(() => undefined), 20)).resolves.toBeUndefined();
  });

  it("waitForExit with a long timeout leaves no timer and closes the child's handles", async () => {
    const before = activeTimeouts();
    const proc = startNode('console.log("hello")');
    const exit = await waitForExit(proc, 180_000);
    await proc.closed;
    expect(exit.code).toBe(0);
    expect(proc.output().stdout).toContain("hello");
    expect(proc.child.stdout?.destroyed).toBe(true);
    expect(proc.child.stderr?.destroyed).toBe(true);
    expect(activeTimeouts()).toBeLessThanOrEqual(before);
  });

  it("killAndConfirm leaves no timer", async () => {
    const before = activeTimeouts();
    const proc = startNode("setTimeout(() => undefined, 60000)");
    const kill = await killAndConfirm(proc);
    await proc.closed;
    expect(kill.confirmedDead).toBe(true);
    expect(activeTimeouts()).toBeLessThanOrEqual(before);
  });

  it("waitForExit kills a child that outlives the timeout and reports it", async () => {
    const before = activeTimeouts();
    const proc = startNode("setTimeout(() => undefined, 60000)");
    await expect(waitForExit(proc, 300)).rejects.toThrow("did not finish within 300 ms");
    await proc.exit;
    await proc.closed;
    expect(activeTimeouts()).toBeLessThanOrEqual(before);
  });
});
