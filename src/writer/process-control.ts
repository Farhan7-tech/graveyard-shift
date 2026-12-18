/**
 * Starting, identifying and stopping the Writer's Tirion child process.
 *
 * A child is stopped as a tree: on POSIX it leads its own process group (spawned `detached`), so a signal sent to the
 * negative pid reaches everything it started; on Windows `taskkill /T` does the same. A stamp of the process's start
 * time is recorded when it is spawned, so that a later recovery never kills an unrelated process that was handed the
 * same pid after the child died.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** After SIGTERM the process group gets this long to leave before SIGKILL. */
export const TERM_GRACE_MS = 10_000;
/** After SIGKILL the run is reported as finished even if the pipes never close. */
export const KILL_SETTLE_MS = 3_000;

const STAMP_TIMEOUT_MS = 5_000;

function windowsTool(...parts: string[]): string {
  return join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, ...parts);
}

function posixPs(): string | null {
  return ["/bin/ps", "/usr/bin/ps"].find((path) => existsSync(path)) ?? null;
}

function queryStamp(pid: number): string | null {
  if (process.platform === "win32") {
    const script = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`;
    const shell = windowsTool("System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: STAMP_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }
  const ps = posixPs();
  if (ps === null) {
    return null;
  }
  return execFileSync(ps, ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: STAMP_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/**
 * A text that names the process with this pid for as long as it lives: its start time. Null when it cannot be read
 * (the process is gone, or the platform has no tool for it); callers then treat the identity as unknown.
 */
export function processStartStamp(pid: number): string | null {
  try {
    const stamp = queryStamp(pid);
    return stamp === null || stamp === "" ? null : stamp;
  } catch {
    return null;
  }
}

export type Identity = "same" | "different" | "unknown";

/** Whether the process now running under `pid` is the one that was stamped: "unknown" when no stamp was recorded. */
export function sameProcess(pid: number, recordedStamp: string | null | undefined): Identity {
  if (recordedStamp === null || recordedStamp === undefined || recordedStamp === "") {
    return "unknown";
  }
  const now = processStartStamp(pid);
  if (now === null) {
    return "unknown";
  }
  return now === recordedStamp ? "same" : "different";
}

function taskkill(pid: number, force: boolean): void {
  const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
  spawn(windowsTool("System32", "taskkill.exe"), args, { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
}

/** Signals a process and everything it started. `hard` is SIGKILL (or `taskkill /F`), otherwise SIGTERM. */
export function signalProcessTree(pid: number, hard: boolean): void {
  if (process.platform === "win32") {
    taskkill(pid, hard);
    return;
  }
  const signal = hard ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Not a group leader (a child started by an older run): signal the process itself.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/** SIGTERM to the tree, SIGKILL after the grace period. Resolves once the second signal was sent or the pid is gone. */
export async function terminateProcessTree(
  pid: number,
  isAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
  graceMs: number = TERM_GRACE_MS,
): Promise<void> {
  signalProcessTree(pid, false);
  const step = 250;
  for (let waited = 0; waited < graceMs && isAlive(pid); waited += step) {
    await sleep(step);
  }
  if (isAlive(pid)) {
    signalProcessTree(pid, true);
  }
}
