import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { sha256Hex } from "../store/ids.js";

export interface ChildRequest {
  /** Program and arguments. Run directly, never through a shell. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** Called once with the child's pid right after it starts; awaited before waiting for the exit. */
  readonly onSpawn?: (pid: number) => void | Promise<void>;
}

export interface ChildResult {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly spawnError: string | undefined;
  readonly durationMs: number;
}

export interface OutputFileInfo {
  readonly bytes: number;
  readonly sha256: string;
}

/** Environment handed to untrusted child commands: only what a program needs to start. */
export function minimalChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL"]);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Runs one child command with an outer timeout. Output goes straight to files so a killed
 * parent leaves nothing buffered in memory. The child is killed when the timeout fires.
 */
export async function runChild(request: ChildRequest): Promise<ChildResult> {
  const [program, ...args] = request.argv;
  if (program === undefined || program === "") {
    throw new Error("Child command is empty.");
  }
  const started = Date.now();
  const outFd = openSync(request.stdoutPath, "w");
  const errFd = openSync(request.stderrPath, "w");
  try {
    return await new Promise<ChildResult>((resolve, reject) => {
      let timedOut = false;
      let settled = false;
      let pid: number | undefined;
      const child = spawn(program, args, {
        cwd: request.cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", outFd, errFd],
        env: minimalChildEnv(),
      });
      const finish = (result: Omit<ChildResult, "durationMs" | "pid" | "timedOut">): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ ...result, pid, timedOut, durationMs: Date.now() - started });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, request.timeoutMs);
      child.once("error", (error) => {
        finish({ exitCode: null, signal: null, spawnError: error.message });
      });
      child.once("close", (exitCode, signal) => {
        finish({ exitCode, signal, spawnError: undefined });
      });
      if (child.pid !== undefined) {
        pid = child.pid;
        Promise.resolve(request.onSpawn?.(child.pid)).catch((error: unknown) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            child.kill("SIGKILL");
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }
    });
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
}

/** Size and SHA-256 of a captured output file. */
export function describeOutput(path: string): OutputFileInfo {
  return { bytes: statSync(path).size, sha256: sha256Hex(readFileSync(path)) };
}
