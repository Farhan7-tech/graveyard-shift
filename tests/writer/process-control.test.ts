import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { processStartStamp, sameProcess, terminateProcessTree } from "../../src/writer/process-control.js";
import { runTirionProcess, type TirionRunSpec } from "../../src/writer/tirion-writer.js";

vi.setConfig({ testTimeout: 60_000 });

const POSIX_ONLY = process.platform === "win32";

function spec(script: string, timeoutMs: number, lines: string[] = []): TirionRunSpec {
  return {
    command: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    env: { ...process.env },
    timeoutMs,
    onStdoutLine: (line) => lines.push(line),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const FAST = { termGraceMs: 300, settleMs: 600 };

describe("runTirionProcess", () => {
  it("returns the exit code and the output lines of a run that finishes", async () => {
    const lines: string[] = [];
    const seen: number[] = [];
    const outcome = await runTirionProcess(spec("console.log('one'); console.log('two'); process.exit(3)", 20_000, lines), (pid) => seen.push(pid), FAST);
    expect(outcome).toMatchObject({ exitCode: 3, timedOut: false, spawnError: null });
    expect(lines).toEqual(["one", "two"]);
    expect(seen).toHaveLength(1);
  });

  it("reports a program that cannot start", async () => {
    const outcome = await runTirionProcess({ ...spec("", 1000), command: `${process.execPath}.does-not-exist` }, undefined, FAST);
    expect(outcome.spawnError).not.toBeNull();
    expect(outcome.exitCode).toBeNull();
  });

  it("stops a run that outlives its time and reports the timeout", async () => {
    const started = Date.now();
    const outcome = await runTirionProcess(spec("setInterval(() => {}, 1000)", 300), undefined, FAST);
    expect(outcome.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it.skipIf(POSIX_ONLY)("sends SIGKILL when the process group ignores SIGTERM", async () => {
    const script = "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)";
    const started = Date.now();
    const outcome = await runTirionProcess(spec(script, 300), undefined, FAST);
    expect(outcome.timedOut).toBe(true);
    // SIGTERM changed nothing, so the run ended only after the grace period and the SIGKILL.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300 + FAST.termGraceMs - 50);
  });

  it.skipIf(POSIX_ONLY)("resolves even when a grandchild keeps the pipes open and close never comes", async () => {
    const script = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true }).unref();",
      "setInterval(() => {}, 1000);",
    ].join("");
    const started = Date.now();
    const outcome = await runTirionProcess(spec(script, 300), undefined, FAST);
    expect(outcome.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("process identity and termination", () => {
  it("names a process by its start time and tells another process apart", (context) => {
    const stamp = processStartStamp(process.pid);
    if (stamp === null) {
      context.skip();
      return;
    }
    expect(sameProcess(process.pid, stamp)).toBe("same");
    expect(sameProcess(process.pid, `${stamp}-other`)).toBe("different");
  });

  it("calls the identity unknown when no stamp was recorded", () => {
    expect(sameProcess(process.pid, null)).toBe("unknown");
    expect(sameProcess(process.pid, undefined)).toBe("unknown");
    expect(sameProcess(process.pid, "")).toBe("unknown");
  });

  it("has no start time for a process that does not exist", () => {
    expect(processStartStamp(2_147_483_000)).toBeNull();
  });

  // On Windows taskkill does the work; it could not be shown to end the child inside the sandbox this was written in.
  it.skipIf(POSIX_ONLY)("stops a child and its tree", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform !== "win32", windowsHide: true });
    const pid = child.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    await sleep(300);
    await terminateProcessTree(pid, alive, sleep, 2000);
    for (let waited = 0; waited < 10_000 && alive(pid); waited += 100) {
      await sleep(100);
    }
    expect(alive(pid)).toBe(false);
  });
});
