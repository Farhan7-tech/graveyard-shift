import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { WORK_ROOT_VARIABLE } from "../../src/fs/workspace.js";
import { readJsonl, type LogRecord } from "../../src/log/jsonl.js";

/** A coordinator running as its own OS process (the real CLI, not an in-process call). */
export interface CoordinatorProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  /** Settles when the process has exited. */
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Settles when the child's stdout and stderr handles are closed (they are destroyed shortly after exit if still open). */
  readonly closed: Promise<void>;
  readonly output: () => { stdout: string; stderr: string };
}

export interface StartOptions {
  /** Repository root: where tsx and src/cli.ts are resolved from. */
  readonly repoRoot: string;
  /** Work root handed to the child as GRAVEYARD_WORK_ROOT; the names below are resolved inside it. */
  readonly workRoot: string;
  readonly campaign: string;
  /** Name (not a path) of the items file inside the work root. */
  readonly itemsName: string;
  /** Name (not a path) of the state directory inside the work root. */
  readonly stateName: string;
  readonly hold?: string;
}

/** Starts `node --import tsx src/cli.ts run ...` directly (no shell), so the pid is the coordinator's own. */
export function startCoordinator(options: StartOptions): CoordinatorProcess {
  const args = [
    "--import",
    "tsx",
    join(options.repoRoot, "src", "cli.ts"),
    "run",
    "--campaign",
    options.campaign,
    "--items",
    options.itemsName,
    "--state",
    options.stateName,
    ...(options.hold === undefined ? [] : ["--hold", options.hold]),
  ];
  return spawnTracked(process.execPath, args, options.repoRoot, { ...process.env, [WORK_ROOT_VARIABLE]: options.workRoot });
}

/** After the child exits, how long its stdout and stderr may stay open before they are destroyed. */
const STDIO_GRACE_MS = 1000;

/**
 * Spawns a child without a shell and tracks its exit, its output and its stdio handles. Once the child has
 * exited, any stdio pipe that is still open (a grandchild may hold it) is destroyed after a short grace
 * period, so the handles cannot keep this process alive.
 */
export function spawnTracked(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): CoordinatorProcess {
  const child = spawn(executable, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
  let grace: NodeJS.Timeout | undefined;
  const closed = new Promise<void>((resolve) => {
    child.once("exit", () => {
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, STDIO_GRACE_MS);
    });
    const done = (): void => {
      clearTimeout(grace);
      resolve();
    };
    child.once("close", done);
    child.once("error", done);
  });
  if (child.pid === undefined) {
    throw new Error("The coordinator process did not start.");
  }
  return { child, pid: child.pid, exit, closed, output: () => ({ stdout, stderr }) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Resolves with the promise's value, or undefined after `ms`. The timer is always cleared once the race settles. */
export async function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Polls the run log until a record matches. Fails if the process exits first or the time runs out.
 * A torn last line is tolerated by the reader.
 */
export async function waitForLogEvent(
  stateDir: string,
  predicate: (record: LogRecord) => boolean,
  options: { timeoutMs: number; process?: CoordinatorProcess },
): Promise<LogRecord> {
  const deadline = Date.now() + options.timeoutMs;
  let exited = false;
  void options.process?.exit.then(() => {
    exited = true;
  });
  for (;;) {
    const found = readJsonl(join(stateDir, "run.jsonl")).records.find(predicate);
    if (found !== undefined) {
      return found;
    }
    if (exited) {
      const output = options.process?.output();
      throw new Error(`The coordinator exited before the expected log event.\n${output?.stderr.slice(-1500) ?? ""}`);
    }
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the expected log event.");
    }
    await sleep(40);
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Kills with SIGKILL (abrupt TerminateProcess on Windows) and confirms the process is gone. */
export async function killAndConfirm(
  proc: CoordinatorProcess,
): Promise<{ signalSent: "SIGKILL"; exitSignal: string | null; exitCode: number | null; confirmedDead: boolean }> {
  proc.child.kill("SIGKILL");
  const exit = await raceTimeout(proc.exit, 15_000);
  const confirmedDead = exit !== undefined && !isAlive(proc.pid);
  return { signalSent: "SIGKILL", exitSignal: exit?.signal ?? null, exitCode: exit?.code ?? null, confirmedDead };
}

/** Waits for a coordinator to finish on its own; kills it and fails after the timeout. */
export async function waitForExit(
  proc: CoordinatorProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const result = await raceTimeout(proc.exit, timeoutMs);
  if (result === undefined) {
    proc.child.kill("SIGKILL");
    throw new Error(`The coordinator did not finish within ${timeoutMs} ms.\n${proc.output().stderr.slice(-1500)}`);
  }
  return result;
}
