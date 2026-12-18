/**
 * Fakes for the Gatekeeper's tests: a remote that is a bare repository sharing the clone's objects (so no Git transport
 * is needed), a GitHub whose branches live in that repository, and a SonarQube that analyses whatever head the branch has.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GatekeeperConfig } from "../../src/gatekeeper/config.js";
import type { GithubClient, PullRequestDraft, PullRequestInfo, RepoInfo } from "../../src/gatekeeper/github.js";
import type { RunGitFn } from "../../src/gatekeeper/publisher.js";
import type { SonarClient, SonarGate, SonarIssue, SonarPullRequest } from "../../src/gatekeeper/sonar.js";
import { runGit } from "../../src/pipeline/git.js";
import { gitExecutable } from "../../src/tools/executables.js";
import { git } from "../helpers/fixture.js";

export interface RecordedPush {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv | undefined;
}

/** True when Git can use its local transport here (some sandboxes forbid it). */
export function localTransportWorks(repo: string, bare: string): boolean {
  try {
    execFileSync(gitExecutable(), ["-C", repo, "ls-remote", bare], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * A bare repository standing in for the fork. Pushes are intercepted at the Git runner: the argv and environment are
 * recorded, a fast-forward or a new branch updates the bare repository, and a push that is not a fast-forward is
 * rejected, as Git itself would.
 */
export class FakeRemote {
  readonly bare: string;
  readonly pushes: RecordedPush[] = [];
  /** Every call of the Git runner, push or not. */
  readonly calls: RecordedPush[] = [];

  constructor(
    root: string,
    private readonly clone: string,
  ) {
    this.bare = join(root, "fork.git");
    execFileSync(gitExecutable(), ["init", "--bare", "--quiet", this.bare], { windowsHide: true });
    mkdirSync(join(this.bare, "objects", "info"), { recursive: true });
    writeFileSync(join(this.bare, "objects", "info", "alternates"), `${join(clone, ".git", "objects").replaceAll("\\", "/")}\n`);
  }

  branchSha(branch: string): string | undefined {
    try {
      return git(this.bare, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    } catch {
      return undefined;
    }
  }

  readonly run: RunGitFn = async (repo, hooks, args, options) => {
    this.calls.push({ args: [...args], env: options?.env });
    if (!args.includes("push")) return runGit(repo, hooks, args, options);
    this.pushes.push({ args: [...args], env: options?.env });
    // A dry run contacts the remote but writes no ref.
    if (args.includes("--dry-run")) return { code: 0, stdout: "", stderr: "" };
    const spec = args.at(-1) ?? "";
    const [sha = "", ref = ""] = spec.split(":");
    const current = this.branchSha(ref.replace(/^refs\/heads\//, ""));
    if (current !== undefined && !this.isAncestor(current, sha)) {
      return { code: 1, stdout: "", stderr: " ! [rejected] (non-fast-forward)" };
    }
    git(this.bare, ["update-ref", ref, sha]);
    return { code: 0, stdout: "", stderr: "" };
  };

  private isAncestor(ancestor: string, descendant: string): boolean {
    try {
      execFileSync(gitExecutable(), ["-C", this.clone, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore", windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }
}

export function forkInfo(config: GatekeeperConfig): RepoInfo {
  return { fullName: config.fullName, ownerLogin: config.owner, fork: true, parentFullName: config.upstreamFullName, defaultBranch: config.defaultBranch };
}

/** GitHub with the fork's branches in a FakeRemote and pull requests in memory. */
export class FakeGithub implements GithubClient {
  info: RepoInfo;
  readonly prs: PullRequestInfo[] = [];
  created = 0;
  updated = 0;
  /** One-shot crashes. */
  crashBeforeCreate = false;
  crashAfterCreate = false;

  constructor(
    private readonly remote: FakeRemote,
    private readonly config: GatekeeperConfig,
  ) {
    this.info = forkInfo(config);
  }

  getRepo(): Promise<RepoInfo> {
    return Promise.resolve(this.info);
  }

  getBranchSha(branch: string): Promise<string | undefined> {
    return Promise.resolve(this.remote.branchSha(branch));
  }

  findPullRequest(branch: string): Promise<PullRequestInfo | undefined> {
    const found = this.prs.filter((p) => p.headRef === branch);
    return Promise.resolve(found.find((p) => p.state === "open") ?? found[0]);
  }

  createDraftPullRequest(draft: PullRequestDraft): Promise<PullRequestInfo> {
    if (this.crashBeforeCreate) {
      this.crashBeforeCreate = false;
      return Promise.reject(new Error("simulated crash before the pull request was created"));
    }
    const number = this.prs.length + 1;
    const pr: PullRequestInfo = {
      number,
      url: `https://github.com/${this.config.fullName}/pull/${number}`,
      state: "open",
      merged: false,
      draft: true,
      title: draft.title,
      body: draft.body,
      baseRepo: this.config.fullName,
      baseRef: draft.base,
      headRef: draft.branch,
    };
    this.prs.push(pr);
    this.created += 1;
    if (this.crashAfterCreate) {
      this.crashAfterCreate = false;
      return Promise.reject(new Error("simulated crash after the pull request was created"));
    }
    return Promise.resolve(pr);
  }

  updatePullRequest(number: number, change: { readonly title: string; readonly body: string }): Promise<PullRequestInfo> {
    const index = this.prs.findIndex((p) => p.number === number);
    const existing = this.prs[index];
    if (existing === undefined) return Promise.reject(new Error(`no pull request ${number}`));
    const next = { ...existing, ...change };
    this.prs[index] = next;
    this.updated += 1;
    return Promise.resolve(next);
  }
}

export interface SonarScript {
  /** Gate and issues for the n-th distinct head SonarQube has seen (0 for the first). */
  readonly gate: (headIndex: number) => SonarGate;
  readonly issues: (headIndex: number) => readonly SonarIssue[];
}

/** SonarQube that analyses the head of the pull request's branch, unless told to answer for another commit. */
export class FakeSonar implements SonarClient {
  stale = false;
  readonly heads: string[] = [];

  constructor(
    private readonly github: FakeGithub,
    private readonly script: SonarScript,
  ) {}

  private async currentIndex(): Promise<number> {
    const pr = this.github.prs[0];
    const sha = pr === undefined ? undefined : await this.github.getBranchSha(pr.headRef);
    if (sha === undefined) return -1;
    if (!this.heads.includes(sha)) this.heads.push(sha);
    return this.heads.indexOf(sha);
  }

  async listPullRequests(): Promise<readonly SonarPullRequest[]> {
    const pr = this.github.prs[0];
    const index = await this.currentIndex();
    if (pr === undefined || index < 0) return [];
    return [
      {
        key: String(pr.number),
        commitSha: this.stale ? "0".repeat(40) : (this.heads[index] ?? null),
        analysisDate: "2026-01-02T03:04:05+0000",
        qualityGate: this.script.gate(index).status,
      },
    ];
  }

  async projectStatus(): Promise<SonarGate> {
    return this.script.gate(await this.currentIndex());
  }

  async openIssues(): Promise<readonly SonarIssue[]> {
    return this.script.issues(await this.currentIndex());
  }

  dashboardUrl(project: string, pullRequest: number): string {
    return `https://sonarcloud.io/dashboard?id=${project}&pullRequest=${pullRequest}`;
  }
}

export const PASSING: SonarGate = { status: "OK", conditions: [] };
export const FAILING: SonarGate = { status: "ERROR", conditions: [{ metric: "new_violations", status: "ERROR", actual: "1", threshold: "0" }] };

/** A fake clock for the Gatekeeper: sleeping advances it. */
export function fakeClock(): { now: () => Date; sleep: (ms: number) => Promise<void>; ticks: () => number } {
  let time = Date.parse("2026-01-02T00:00:00Z");
  let ticks = 0;
  return {
    now: () => new Date(time),
    sleep: (ms) => {
      time += ms;
      ticks += 1;
      return Promise.resolve();
    },
    ticks: () => ticks,
  };
}
