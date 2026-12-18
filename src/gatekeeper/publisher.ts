/**
 * Publishing a class branch to the fork over HTTPS, with Git.
 *
 * The token reaches Git in one way only: a GIT_ASKPASS helper (a small script in the state directory) that prints it
 * from an environment variable of the Git child process. It is never in an argument, a URL, .git/config, a log or a
 * file. Hooks are off (core.hooksPath is an empty directory), credential helpers are off, nothing is prompted, and a
 * push is never forced: Git itself refuses anything but a new branch or a fast-forward.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../env.js";
import { runGit, type GitOutput, type GitRun } from "../pipeline/git.js";
import type { GatekeeperConfig } from "./config.js";
import { GatekeeperError } from "./types.js";

/** The only variable that carries the token, and only in the environment of a Git child process. */
export const ASKPASS_TOKEN_VARIABLE = "GS_GITHUB_TOKEN";

export interface GitPublisher {
  /** Whether `ancestor` is an ancestor of (or equal to) `descendant` in the local clone; false when it is unknown there. */
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  /** Creates the branch at `commit` or fast-forwards it; never forces. */
  push(branch: string, commit: string): Promise<void>;
  /**
   * Preflight: `git push --dry-run` of `commit` to refs/heads/graveyard/access-check. A dry run still asks the remote for
   * its receive-pack service, which GitHub grants only to a token with write access, and it writes no ref anywhere.
   * Throws a GatekeeperError carrying Git's redacted error when the remote refuses.
   */
  checkAccess(commit: string): Promise<void>;
}

/** The ref the access preflight names. It is never written: the push is a dry run. */
export const ACCESS_CHECK_REF = "refs/heads/graveyard/access-check";

export type RunGitFn = (repo: string, hooksDir: string, args: readonly string[], options?: GitRun) => Promise<GitOutput>;

export interface PublisherOptions {
  readonly repo: string;
  readonly hooksDir: string;
  /** Directory for the askpass helper (created if missing). */
  readonly askpassDir: string;
  readonly config: GatekeeperConfig;
  readonly token: string;
  /** Test seam: replaces the Git runner (to see argv and environment). */
  readonly run?: RunGitFn;
  /** Test seam: push to this local path instead of the fork's HTTPS URL. */
  readonly remoteOverride?: string;
}

const POSIX_HELPER = ["#!/bin/sh", 'case "$1" in', String.raw`  Username*) printf '%s\n' x-access-token ;;`, String.raw`  *) printf '%s\n' "$${ASKPASS_TOKEN_VARIABLE}" ;;`, "esac", ""].join("\n");

const WINDOWS_HELPER = [
  "@echo off",
  'set "prompt_text=%~1"',
  'if /i "%prompt_text:~0,8%"=="Username" (',
  "  echo x-access-token",
  ") else (",
  `  echo %${ASKPASS_TOKEN_VARIABLE}%`,
  ")",
  "",
].join("\r\n");

/** Writes the helper script and returns its path. The script holds no secret. */
export function writeAskpassHelper(dir: string, platform: NodeJS.Platform = process.platform): string {
  mkdirSync(dir, { recursive: true });
  const windows = platform === "win32";
  const path = join(dir, windows ? "askpass.cmd" : "askpass.sh");
  writeFileSync(path, windows ? WINDOWS_HELPER : POSIX_HELPER, { mode: 0o700 });
  if (!windows) chmodSync(path, 0o700);
  return path;
}

/** The HTTPS URL of the fork, without credentials. */
export function forkRemoteUrl(config: GatekeeperConfig): string {
  return `https://github.com/${config.owner}/${config.repo}.git`;
}

const BRANCH = /^graveyard\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function createGitPublisher(options: PublisherOptions): GitPublisher {
  const run = options.run ?? runGit;
  const remote = options.remoteOverride ?? forkRemoteUrl(options.config);
  if (/apache\//i.test(remote) || remote.includes("@")) throw new GatekeeperError("The push remote must be the fork's plain URL.");
  const helper = writeAskpassHelper(options.askpassDir);
  const pushEnv: NodeJS.ProcessEnv = {
    GIT_ASKPASS: helper,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    [ASKPASS_TOKEN_VARIABLE]: options.token,
  };
  return {
    isAncestor: async (ancestor, descendant) => {
      const known = await run(options.repo, options.hooksDir, ["cat-file", "-e", `${ancestor}^{commit}`]);
      if (known.code !== 0) return false;
      const result = await run(options.repo, options.hooksDir, ["merge-base", "--is-ancestor", ancestor, descendant]);
      return result.code === 0;
    },
    push: async (branch, commit) => {
      if (!BRANCH.test(branch) || branch.includes("..")) throw new GatekeeperError(`Refusing to push the unexpected branch name ${JSON.stringify(branch)}.`);
      if (!/^[0-9a-f]{40}$/.test(commit)) throw new GatekeeperError("Refusing to push something that is not a full commit SHA.");
      const result = await run(
        options.repo,
        options.hooksDir,
        ["-c", "credential.helper=", "push", "--no-verify", remote, `${commit}:refs/heads/${branch}`],
        { env: pushEnv },
      );
      if (result.code !== 0) throw new GatekeeperError(redactSecrets(`git push of ${branch} failed (exit ${result.code}): ${result.stderr.trim()}`));
    },
    checkAccess: async (commit) => {
      if (!/^[0-9a-f]{40}$/.test(commit)) throw new GatekeeperError("Refusing to test access with something that is not a full commit SHA.");
      const result = await run(
        options.repo,
        options.hooksDir,
        ["-c", "credential.helper=", "push", "--dry-run", "--no-verify", remote, `${commit}:${ACCESS_CHECK_REF}`],
        { env: pushEnv },
      );
      if (result.code !== 0) throw new GatekeeperError(redactSecrets(`git push --dry-run failed (exit ${result.code}): ${result.stderr.trim()}`));
    },
  };
}
