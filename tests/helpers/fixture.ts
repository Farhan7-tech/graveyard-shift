import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitExecutable } from "../../src/tools/executables.js";

/** Creates a fresh temporary directory; the caller removes it. */
export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `gs-${prefix}-`));
}

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function git(repo: string, args: string[]): string {
  return execFileSync(gitExecutable(), ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

/** A local Git repository with one commit. Returns the commit id. */
export function makeRepo(repo: string): string {
  mkdirSync(repo, { recursive: true });
  execFileSync(gitExecutable(), ["init", "--quiet", repo], { windowsHide: true });
  writeFileSync(join(repo, "README.txt"), "fixture\n");
  git(repo, ["add", "README.txt"]);
  git(repo, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "fixture commit",
  ]);
  return git(repo, ["rev-parse", "HEAD"]);
}

/** A second, different commit in the same repository. */
export function addCommit(repo: string, name: string): string {
  writeFileSync(join(repo, name), `${name}\n`);
  git(repo, ["add", name]);
  git(repo, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    `add ${name}`,
  ]);
  return git(repo, ["rev-parse", "HEAD"]);
}

export interface FixtureItem {
  key: string;
  payload: {
    verify: { argv: string[]; timeoutMs: number };
    publish: { repoPath: string; commit: string };
  };
}

/** Work items whose verify command is a short real Node child process. */
export function makeItems(repo: string, commit: string, count: number, verifyMs = 100): FixtureItem[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `item-${index + 1}`,
    payload: {
      verify: {
        argv: [process.execPath, "-e", `setTimeout(() => console.log("verified item ${index + 1}"), ${verifyMs})`],
        timeoutMs: 60_000,
      },
      publish: { repoPath: repo, commit },
    },
  }));
}
