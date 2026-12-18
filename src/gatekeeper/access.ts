/**
 * `gatekeeper --check-access`: a preflight that says whether the GitHub token can push to the fork before a long
 * campaign depends on it. It verifies the fork rules, then runs `git push --dry-run` of the base commit to
 * refs/heads/graveyard/access-check through the publisher's askpass mechanism. A dry run asks GitHub for the
 * receive-pack service, which requires write access, and writes nothing: no ref is ever created.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TARGET_CONFIG, loadFixedInputs, type FixedInputs } from "../pipeline/config.js";
import { gatekeeperConfig, TOKEN_VARIABLE } from "./config.js";
import { assertSafeFork, createGithubClient, type GithubClient } from "./github.js";
import { createGitPublisher, type GitPublisher, type RunGitFn } from "./publisher.js";
import { GatekeeperError } from "./types.js";

export interface AccessCheckOptions {
  readonly workRoot: string;
  readonly targetRepo: string;
  /** A file name inside config/ (default: config/target.json). */
  readonly targetConfig?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  // ---- seams for tests ----
  readonly fixed?: FixedInputs;
  readonly github?: GithubClient;
  readonly publisher?: GitPublisher;
  readonly remoteOverride?: string;
  readonly gitRun?: RunGitFn;
}

/** Resolves when the token can push to the fork; throws a GatekeeperError (message already redacted) otherwise. */
export async function checkAccess(options: AccessCheckOptions): Promise<void> {
  const env = options.env ?? process.env;
  const fixed = options.fixed ?? loadFixedInputs(undefined, options.targetConfig ?? DEFAULT_TARGET_CONFIG);
  const config = gatekeeperConfig(fixed.target);
  const token = env[TOKEN_VARIABLE] ?? "";
  if (token === "" && options.github === undefined) throw new GatekeeperError(`${TOKEN_VARIABLE} is not set; it must be a fine-grained token limited to the fork.`);
  const github = options.github ?? createGithubClient({ config, token });
  assertSafeFork(await github.getRepo(), config);
  const dir = join(options.workRoot, "access-check");
  const hooksDir = join(dir, "empty-git-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const publisher =
    options.publisher ??
    createGitPublisher({
      repo: options.targetRepo,
      hooksDir,
      askpassDir: join(dir, "askpass"),
      config,
      token,
      ...(options.remoteOverride === undefined ? {} : { remoteOverride: options.remoteOverride }),
      ...(options.gitRun === undefined ? {} : { run: options.gitRun }),
    });
  await publisher.checkAccess(fixed.target.baseCommit);
}
