/**
 * Git plumbing for accepted tests.
 *
 * An accepted test becomes one commit in the local target clone, built without touching the clone's checked-out files
 * or its index: a temporary index file, `hash-object`, `update-index`, `write-tree` and `commit-tree`. Hooks are
 * off, the author and committer are fixed and the commit date is the base commit's date, so the same content on the
 * same parent always gives the same commit id. Nothing is ever pushed.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../env.js";
import { gitExecutable } from "../tools/executables.js";

export const COMMIT_AUTHOR_NAME = "Graveyard Shift";
export const COMMIT_AUTHOR_EMAIL = "graveyard@example.invalid";
export const COMMIT_MESSAGE = "Add Graveyard Shift test\n";

const GIT_TIMEOUT_MS = 120_000;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export interface GitRun {
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string | Buffer;
  readonly cwd?: string;
}

export interface GitOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function cleanEnv(extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  return { ...env, ...extra };
}

/** Runs git with no shell; `-c` settings turn hooks, line-ending conversion and signing off. */
export function runGit(repo: string, hooksDir: string, args: readonly string[], options: GitRun = {}): Promise<GitOutput> {
  const full = [
    "-c",
    `core.hooksPath=${hooksDir}`,
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "commit.gpgsign=false",
    "-C",
    repo,
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(gitExecutable(), full, {
      env: cleanEnv(options.env),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`git ${args[0] ?? ""} could not run: ${redactSecrets(error.message)}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.end(options.input);
  });
}

async function must(repo: string, hooksDir: string, args: readonly string[], options: GitRun = {}): Promise<string> {
  const result = await runGit(repo, hooksDir, args, options);
  if (result.code !== 0) {
    throw new Error(`git ${args[0] ?? ""} failed (exit ${result.code}): ${redactSecrets(result.stderr.trim())}`);
  }
  return result.stdout.trim();
}

export class PlumbingError extends Error {
  override readonly name = "PlumbingError";
}

export interface TestCommitRequest {
  readonly repo: string;
  readonly hooksDir: string;
  /** A directory for the temporary index file; created if missing. */
  readonly scratchDir: string;
  readonly baseCommit: string;
  /** The base commit, or the class's previous accepted commit. */
  readonly parentCommit: string;
  /** Repository-relative path of the test file. */
  readonly testPath: string;
  readonly content: string;
}

export interface TestCommit {
  readonly commit: string;
  readonly tree: string;
  readonly blob: string;
}

function checkCommit(value: string, what: string): void {
  if (!COMMIT_PATTERN.test(value)) throw new PlumbingError(`${what} must be a full 40-character lowercase hex SHA`);
}

/** The committer date of a commit as strict ISO 8601, used for every commit made on top of it. */
export async function commitDate(repo: string, hooksDir: string, commit: string): Promise<string> {
  checkCommit(commit, "commit");
  return must(repo, hooksDir, ["show", "-s", "--format=%cI", commit]);
}

/** Content of a file at a commit; null when the path does not exist there. */
export async function showFile(repo: string, hooksDir: string, commit: string, path: string): Promise<string | null> {
  checkCommit(commit, "commit");
  const result = await runGit(repo, hooksDir, ["show", `${commit}:${path}`]);
  return result.code === 0 ? result.stdout : null;
}

/**
 * Creates the commit: the parent's tree plus the test file, nothing else. Deterministic: the same parent, path and
 * content always give the same commit id. Returns the ids without creating a ref.
 */
export async function createTestCommit(request: TestCommitRequest): Promise<TestCommit> {
  const { repo, hooksDir, scratchDir } = request;
  checkCommit(request.baseCommit, "baseCommit");
  checkCommit(request.parentCommit, "parentCommit");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(request.testPath) || request.testPath.split("/").some((s) => s === ".." || s === "")) {
    throw new PlumbingError(`test path ${JSON.stringify(request.testPath)} is not a plain repository-relative path`);
  }
  mkdirSync(scratchDir, { recursive: true });
  const indexFile = join(scratchDir, "index.tmp");
  rmSync(indexFile, { force: true });
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: indexFile };
  try {
    await must(repo, hooksDir, ["read-tree", request.parentCommit], { env });
    const blob = await must(repo, hooksDir, ["hash-object", "-w", "--stdin"], { env, input: request.content });
    await must(repo, hooksDir, ["update-index", "--add", "--cacheinfo", `100644,${blob},${request.testPath}`], { env });
    const tree = await must(repo, hooksDir, ["write-tree"], { env });
    const date = await commitDate(repo, hooksDir, request.baseCommit);
    const identity: NodeJS.ProcessEnv = {
      GIT_AUTHOR_NAME: COMMIT_AUTHOR_NAME,
      GIT_AUTHOR_EMAIL: COMMIT_AUTHOR_EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: COMMIT_AUTHOR_NAME,
      GIT_COMMITTER_EMAIL: COMMIT_AUTHOR_EMAIL,
      GIT_COMMITTER_DATE: date,
    };
    const commit = await must(repo, hooksDir, ["commit-tree", tree, "-p", request.parentCommit, "-m", COMMIT_MESSAGE.trimEnd()], {
      env: identity,
    });
    checkCommit(commit, "the new commit");
    return { commit, tree, blob };
  } finally {
    rmSync(indexFile, { force: true });
  }
}

/** The files a commit changes relative to its first parent. */
export async function changedPaths(repo: string, hooksDir: string, commit: string): Promise<string[]> {
  checkCommit(commit, "commit");
  const out = await must(repo, hooksDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", commit]);
  return out === "" ? [] : out.split("\n");
}

/** `git diff` between two commits for one path, with plain `a/` and `b/` prefixes. */
export async function patchBetween(repo: string, hooksDir: string, from: string, to: string, path: string): Promise<string> {
  checkCommit(from, "from");
  checkCommit(to, "to");
  const result = await runGit(repo, hooksDir, [
    "diff",
    "--binary",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    from,
    to,
    "--",
    path,
  ]);
  if (result.code !== 0) throw new Error(`git diff failed (exit ${result.code}): ${redactSecrets(result.stderr.trim())}`);
  return result.stdout;
}

/** Removes a detached worktree registered in `repo`, then prunes stale registrations. */
export async function removeWorktree(repo: string, hooksDir: string, path: string): Promise<void> {
  await runGit(repo, hooksDir, ["worktree", "remove", "--force", path]);
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await runGit(repo, hooksDir, ["worktree", "prune"]);
}

/** Ref of an accepted test: refs/heads/graveyard/<campaign>/<Class>-<hash8>. */
export function acceptedRefName(campaignId: string, className: string, itemId: string): string {
  const last = className.slice(className.lastIndexOf(".") + 1).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const hash = itemId.replace(/^wi_/, "").slice(0, 8);
  return `refs/heads/graveyard/${campaignId}/${last}-${hash}`;
}
