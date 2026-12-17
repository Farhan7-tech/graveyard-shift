import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { redactSecrets } from "../env.js";
import { gitExecutable } from "../tools/executables.js";

const GIT_TIMEOUT_MS = 30_000;

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Environment for Git calls: no inherited repository overrides, no prompts. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) {
      env[key] = value;
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/**
 * A local Git repository, driven through the `git` executable (no shell). Hooks are disabled
 * for every call by pointing core.hooksPath at an empty directory.
 */
export class GitRepo {
  readonly #repoPath: string;
  readonly #hooksDir: string;

  /** `hooksDir` is created if missing and must stay empty. */
  constructor(repoPath: string, hooksDir: string) {
    this.#repoPath = repoPath;
    this.#hooksDir = hooksDir;
    mkdirSync(hooksDir, { recursive: true });
  }

  #git(args: readonly string[]): Promise<GitResult> {
    const full = ["-c", `core.hooksPath=${this.#hooksDir}`, "-C", this.#repoPath, ...args];
    return new Promise((resolve, reject) => {
      execFile(
        gitExecutable(),
        full,
        { env: gitEnv(), timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ code: 0, stdout, stderr });
            return;
          }
          const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
          if (typeof code === "number") {
            resolve({ code, stdout, stderr });
            return;
          }
          reject(new Error(`git ${args[0] ?? ""} could not run: ${redactSecrets(error.message)}`));
        },
      );
    });
  }

  async #must(args: readonly string[]): Promise<string> {
    const result = await this.#git(args);
    if (result.code !== 0) {
      throw new Error(`git ${args[0] ?? ""} failed (exit ${result.code}): ${redactSecrets(result.stderr.trim())}`);
    }
    return result.stdout.trim();
  }

  /** Full object name of the commit `commit` resolves to; throws if it is not a commit in this repository. */
  async resolveCommit(commit: string): Promise<string> {
    const result = await this.#git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
    if (result.code !== 0 || result.stdout.trim() === "") {
      throw new Error(`Commit ${commit} does not exist in the target repository.`);
    }
    return result.stdout.trim();
  }

  /** Object name the ref points to, or undefined when the ref does not exist. */
  async readRef(ref: string): Promise<string | undefined> {
    const result = await this.#git(["rev-parse", "--verify", "--quiet", ref]);
    return result.code === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : undefined;
  }

  /** Creates the ref atomically: it fails if the ref already exists (zero old value). Returns whether it was created. */
  async createRef(ref: string, commit: string): Promise<boolean> {
    const zero = "0".repeat(commit.length);
    const result = await this.#git(["update-ref", "--", ref, commit, zero]);
    return result.code === 0;
  }

  /** Every ref under `prefix` as "<ref> <object name>" pairs. */
  async listRefs(prefix: string): Promise<{ ref: string; commit: string }[]> {
    const out = await this.#must(["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
    return out === ""
      ? []
      : out.split("\n").map((line) => {
          const [ref = "", commit = ""] = line.trim().split(" ");
          return { ref, commit };
        });
  }
}

export type RefOutcome =
  | { readonly action: "created"; readonly commit: string }
  | { readonly action: "reused"; readonly commit: string }
  | { readonly action: "conflict"; readonly commit: string; readonly existing: string };

/**
 * Reconcile-before-act for one Git ref: look it up first. Present with the expected commit is
 * reused; present with another commit is a conflict (the caller parks the item); absent is
 * created atomically. If a concurrent creator wins the race, the lookup runs again.
 */
export async function reconcileRef(repo: GitRepo, ref: string, commit: string): Promise<RefOutcome> {
  const expected = await repo.resolveCommit(commit);
  for (let round = 0; round < 3; round += 1) {
    const existing = await repo.readRef(ref);
    if (existing !== undefined) {
      return existing === expected
        ? { action: "reused", commit: expected }
        : { action: "conflict", commit: expected, existing };
    }
    if (await repo.createRef(ref, expected)) {
      return { action: "created", commit: expected };
    }
  }
  throw new Error(`Could not create ${ref}: update-ref kept failing although the ref is absent.`);
}

/** The ref a work item publishes to. */
export function itemRefName(campaignId: string, itemId: string): string {
  return `refs/graveyard/${campaignId}/${itemId}`;
}
