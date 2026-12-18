/**
 * GitHub over its REST API, bound to one repository: the fork. Every call goes to /repos/<fork>; the client has no way
 * to name another repository, to merge, or to delete. The token travels only in the Authorization header.
 */
import { redactSecrets } from "../env.js";
import { isRecord } from "../json.js";
import type { GatekeeperConfig } from "./config.js";
import { GatekeeperError } from "./types.js";

export interface RepoInfo {
  readonly fullName: string;
  readonly ownerLogin: string;
  readonly fork: boolean;
  readonly parentFullName: string | null;
  readonly defaultBranch: string;
}

export interface PullRequestInfo {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly baseRepo: string;
  readonly baseRef: string;
  readonly headRef: string;
}

export interface PullRequestDraft {
  readonly title: string;
  readonly body: string;
  /** Head branch in the fork. */
  readonly branch: string;
  /** Base branch: the fork's default branch. */
  readonly base: string;
}

export interface GithubClient {
  getRepo(): Promise<RepoInfo>;
  /** SHA of a branch of the fork, or undefined when it does not exist. */
  getBranchSha(branch: string): Promise<string | undefined>;
  /** The pull request whose head is this branch of the fork (an open one first), or undefined. */
  findPullRequest(branch: string): Promise<PullRequestInfo | undefined>;
  createDraftPullRequest(draft: PullRequestDraft): Promise<PullRequestInfo>;
  /** Changes the title and body only; never the state, the draft flag or the base. */
  updatePullRequest(number: number, change: { readonly title: string; readonly body: string }): Promise<PullRequestInfo>;
}

export class GithubError extends Error {
  override readonly name = "GithubError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Refuses anything but the configured fork of the configured upstream: it must be a fork, owned by the configured
 * owner, not the upstream itself and not an apache repository, and its default branch must be the configured one.
 */
export function assertSafeFork(info: RepoInfo, cfg: GatekeeperConfig): void {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const problems: string[] = [];
  if (!same(info.fullName, cfg.fullName)) problems.push(`GitHub reports ${info.fullName}, not ${cfg.fullName}`);
  if (same(info.fullName, cfg.upstreamFullName) || same(info.ownerLogin, "apache")) problems.push("it is the upstream project or an apache repository");
  if (!info.fork) problems.push("it is not a fork");
  if (!same(info.ownerLogin, cfg.owner)) problems.push(`its owner is ${info.ownerLogin}, not ${cfg.owner}`);
  if (info.parentFullName === null || !same(info.parentFullName, cfg.upstreamFullName)) {
    problems.push(`it is not a fork of ${cfg.upstreamFullName}`);
  }
  if (info.defaultBranch !== cfg.defaultBranch) problems.push(`its default branch is ${info.defaultBranch}, not ${cfg.defaultBranch}`);
  if (problems.length > 0) throw new GatekeeperError(`Refusing to publish to ${info.fullName}: ${problems.join("; ")}.`);
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new GithubError(`GitHub answered without ${what}.`, 0);
  return value;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new GithubError(`GitHub answered without ${what}.`, 0);
  return value;
}

export function parseRepoInfo(json: unknown): RepoInfo {
  const o = record(json, "a repository");
  const parent = o["parent"];
  return {
    fullName: text(o["full_name"], "full_name"),
    ownerLogin: text(record(o["owner"], "owner")["login"], "owner.login"),
    fork: o["fork"] === true,
    parentFullName: isRecord(parent) ? text(parent["full_name"], "parent.full_name") : null,
    defaultBranch: text(o["default_branch"], "default_branch"),
  };
}

export function parsePullRequest(json: unknown): PullRequestInfo {
  const o = record(json, "a pull request");
  const base = record(o["base"], "base");
  const head = record(o["head"], "head");
  const baseRepo = record(base["repo"], "base.repo");
  const number = o["number"];
  if (typeof number !== "number" || !Number.isInteger(number)) throw new GithubError("GitHub answered without a pull request number.", 0);
  return {
    number,
    url: text(o["html_url"], "html_url"),
    state: o["state"] === "open" ? "open" : "closed",
    merged: o["merged"] === true || typeof o["merged_at"] === "string",
    draft: o["draft"] === true,
    title: text(o["title"], "title"),
    body: typeof o["body"] === "string" ? o["body"] : "",
    baseRepo: text(baseRepo["full_name"], "base.repo.full_name"),
    baseRef: text(base["ref"], "base.ref"),
    headRef: text(head["ref"], "head.ref"),
  };
}

export interface GithubClientOptions {
  readonly config: GatekeeperConfig;
  readonly token: string;
  readonly fetch?: typeof fetch;
  readonly apiBase?: string;
  readonly timeoutMs?: number;
}

interface Answer {
  readonly status: number;
  readonly json: unknown;
}

function encodePath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** The fork's pull requests whose head is `branch`, an open one first. */
function chooseHead(list: unknown, branch: string): PullRequestInfo | undefined {
  if (!Array.isArray(list)) throw new GithubError("GitHub answered a pull request search without a list.", 0);
  const found = (list as unknown[]).map(parsePullRequest).filter((pr) => pr.headRef === branch);
  return found.find((pr) => pr.state === "open") ?? found[0];
}

export function createGithubClient(options: GithubClientOptions): GithubClient {
  const { config, token } = options;
  const doFetch = options.fetch ?? fetch;
  const base = options.apiBase ?? "https://api.github.com";
  const repoPath = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "graveyard-shift-gatekeeper",
        ...(token === "" ? {} : { Authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    const raw = await response.text();
    let json: unknown = null;
    try {
      json = raw === "" ? null : JSON.parse(raw);
    } catch {
      json = null;
    }
    return { status: response.status, json };
  };

  const must = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const answer = await call(method, path, body);
    if (answer.status >= 200 && answer.status < 300) return answer.json;
    const message = isRecord(answer.json) && typeof answer.json["message"] === "string" ? answer.json["message"] : "no message";
    throw new GithubError(redactSecrets(`GitHub ${method} ${path} answered ${answer.status}: ${message}`), answer.status);
  };

  return {
    getRepo: async () => parseRepoInfo(await must("GET", repoPath)),
    getBranchSha: async (branch) => {
      const answer = await call("GET", `${repoPath}/git/ref/heads/${encodePath(branch)}`);
      if (answer.status === 404) return undefined;
      if (answer.status !== 200) throw new GithubError(`GitHub answered ${answer.status} for the branch ${branch}.`, answer.status);
      return text(record(record(answer.json, "a ref")["object"], "object")["sha"], "object.sha");
    },
    findPullRequest: async (branch) => {
      const head = encodeURIComponent(`${config.owner}:${branch}`);
      return chooseHead(await must("GET", `${repoPath}/pulls?head=${head}&state=all&per_page=30`), branch);
    },
    createDraftPullRequest: async (draft) =>
      parsePullRequest(
        await must("POST", `${repoPath}/pulls`, { title: draft.title, body: draft.body, head: draft.branch, base: draft.base, draft: true, maintainer_can_modify: false }),
      ),
    updatePullRequest: async (number, change) => parsePullRequest(await must("PATCH", `${repoPath}/pulls/${number}`, { title: change.title, body: change.body })),
  };
}
