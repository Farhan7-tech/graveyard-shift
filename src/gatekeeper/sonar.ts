/**
 * SonarQube Cloud, read through its public API (no token needed for a public project): the analysed pull requests of a
 * project, the quality gate of one pull request and its open issues.
 */
import { redactSecrets } from "../env.js";
import { isRecord } from "../json.js";
import { GatekeeperError, type SonarStatus } from "./types.js";

export interface SonarPullRequest {
  /** The pull request number, as SonarQube keys it. */
  readonly key: string;
  readonly commitSha: string | null;
  readonly analysisDate: string | null;
  /** "OK", "ERROR" or "NONE" as the pull request list reports it. */
  readonly qualityGate: string | null;
}

export interface SonarCondition {
  readonly metric: string;
  readonly status: string;
  readonly actual: string | null;
  readonly threshold: string | null;
}

export interface SonarGate {
  readonly status: string;
  readonly conditions: readonly SonarCondition[];
}

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  /** Component key: "<project>:<path>". */
  readonly component: string;
  readonly line: number | null;
  readonly message: string;
}

export interface SonarClient {
  listPullRequests(project: string): Promise<readonly SonarPullRequest[]>;
  projectStatus(project: string, pullRequest: number): Promise<SonarGate>;
  openIssues(project: string, pullRequest: number): Promise<readonly SonarIssue[]>;
  dashboardUrl(project: string, pullRequest: number): string;
}

/** What waiting for SonarQube came to. */
export interface SonarOutcome {
  readonly status: SonarStatus;
  readonly analysisDate: string | null;
  readonly url: string | null;
  readonly conditions: readonly SonarCondition[];
  readonly issues: readonly SonarIssue[];
  /** Why the status is not conclusive, for a blocker text. */
  readonly detail: string | null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function parsePullRequests(json: unknown): SonarPullRequest[] {
  const list = isRecord(json) ? json["pullRequests"] : undefined;
  if (!Array.isArray(list)) throw new GatekeeperError("SonarQube answered the pull request list without pullRequests.");
  return (list as unknown[]).filter(isRecord).map((o) => ({
    key: str(o["key"]) ?? "",
    commitSha: isRecord(o["commit"]) ? str(o["commit"]["sha"]) : null,
    analysisDate: str(o["analysisDate"]),
    qualityGate: isRecord(o["status"]) ? str(o["status"]["qualityGateStatus"]) : null,
  }));
}

export function parseGate(json: unknown): SonarGate {
  const status = isRecord(json) ? json["projectStatus"] : undefined;
  if (!isRecord(status) || typeof status["status"] !== "string") throw new GatekeeperError("SonarQube answered the quality gate without a status.");
  const conditions = Array.isArray(status["conditions"]) ? (status["conditions"] as unknown[]).filter(isRecord) : [];
  return {
    status: status["status"],
    conditions: conditions.map((c) => ({
      metric: str(c["metricKey"]) ?? "?",
      status: str(c["status"]) ?? "?",
      actual: str(c["actualValue"]),
      threshold: str(c["errorThreshold"]),
    })),
  };
}

export function parseIssues(json: unknown): { issues: SonarIssue[]; total: number } {
  const list = isRecord(json) ? json["issues"] : undefined;
  if (!Array.isArray(list)) throw new GatekeeperError("SonarQube answered the issue search without issues.");
  const issues = (list as unknown[]).filter(isRecord).map((o) => ({
    key: str(o["key"]) ?? "",
    rule: str(o["rule"]) ?? "?",
    severity: str(o["severity"]) ?? "?",
    component: str(o["component"]) ?? "",
    line: typeof o["line"] === "number" ? o["line"] : null,
    message: str(o["message"]) ?? "",
  }));
  const paging = isRecord(json) ? json["paging"] : undefined;
  const total = isRecord(paging) && typeof paging["total"] === "number" ? paging["total"] : issues.length;
  return { issues, total };
}

const PAGE_SIZE = 500;
const MAX_PAGES = 4;

export interface SonarClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export function createSonarClient(options: SonarClientOptions = {}): SonarClient {
  const base = options.baseUrl ?? "https://sonarcloud.io";
  const doFetch = options.fetch ?? fetch;
  const get = async (path: string, query: Record<string, string>): Promise<unknown> => {
    const url = `${base}${path}?${new URLSearchParams(query).toString()}`;
    const response = await doFetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(options.timeoutMs ?? 30_000) });
    if (!response.ok) throw new GatekeeperError(redactSecrets(`SonarQube answered ${response.status} for ${path}.`));
    return (await response.json()) as unknown;
  };
  return {
    listPullRequests: async (project) => parsePullRequests(await get("/api/project_pull_requests/list", { project })),
    projectStatus: async (project, pullRequest) =>
      parseGate(await get("/api/qualitygates/project_status", { projectKey: project, pullRequest: String(pullRequest) })),
    openIssues: async (project, pullRequest) => {
      const all: SonarIssue[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { issues, total } = parseIssues(
          await get("/api/issues/search", { componentKeys: project, pullRequest: String(pullRequest), resolved: "false", ps: String(PAGE_SIZE), p: String(page) }),
        );
        all.push(...issues);
        if (all.length >= total || issues.length === 0) break;
      }
      return all;
    },
    dashboardUrl: (project, pullRequest) => `${base}/dashboard?id=${encodeURIComponent(project)}&pullRequest=${pullRequest}`,
  };
}

export interface WaitInput {
  readonly client: SonarClient;
  readonly project: string;
  readonly pullRequest: number;
  /** The exact commit the analysis must belong to. */
  readonly head: string;
  readonly timeoutMs: number;
  readonly pollMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

interface Poll {
  readonly pr: SonarPullRequest | undefined;
  readonly error: string | null;
}

async function pollOnce(input: WaitInput): Promise<Poll> {
  try {
    const list = await input.client.listPullRequests(input.project);
    return { pr: list.find((p) => p.key === String(input.pullRequest)), error: null };
  } catch (error) {
    return { pr: undefined, error: redactSecrets(error instanceof Error ? error.message : String(error)) };
  }
}

function analysedHead(poll: Poll, head: string): boolean {
  return poll.pr !== undefined && poll.pr.commitSha === head && poll.pr.analysisDate !== null;
}

/** The status to record when the time ran out, from the last thing SonarQube said. */
function timeoutOutcome(last: Poll, input: WaitInput): SonarOutcome {
  const base = { analysisDate: last.pr?.analysisDate ?? null, url: input.client.dashboardUrl(input.project, input.pullRequest), conditions: [], issues: [] };
  if (last.pr === undefined) {
    const why = last.error === null ? "the pull request is not known to SonarQube" : `SonarQube could not be read (${last.error})`;
    return { ...base, status: "MISSING", detail: `no SonarQube analysis for pull request ${input.pullRequest}: ${why}` };
  }
  if (last.pr.commitSha !== input.head) {
    return { ...base, status: "TIMEOUT", detail: `the newest SonarQube analysis is for ${last.pr.commitSha ?? "an unknown commit"}, not for the head ${input.head} (stale)` };
  }
  return { ...base, status: "PENDING", detail: "SonarQube analysed the head but has not produced a quality gate result" };
}

async function readResult(input: WaitInput, analysisDate: string | null): Promise<SonarOutcome | null> {
  const gate = await input.client.projectStatus(input.project, input.pullRequest);
  if (gate.status !== "OK" && gate.status !== "ERROR") return null;
  const issues = await input.client.openIssues(input.project, input.pullRequest);
  return {
    status: gate.status,
    analysisDate,
    url: input.client.dashboardUrl(input.project, input.pullRequest),
    conditions: gate.conditions,
    issues,
    detail: null,
  };
}

/**
 * Polls until SonarQube has analysed exactly `head` and gives a gate, or the time runs out. An analysis of any other
 * commit, an unreadable answer and a missing gate never count as a result.
 */
export async function waitForAnalysis(input: WaitInput): Promise<SonarOutcome> {
  const deadline = input.now() + input.timeoutMs;
  let last: Poll = { pr: undefined, error: null };
  for (;;) {
    last = await pollOnce(input);
    if (analysedHead(last, input.head)) {
      const result = await readResult(input, last.pr?.analysisDate ?? null).catch(() => null);
      if (result !== null) return result;
    }
    if (input.now() >= deadline) return timeoutOutcome(last, input);
    await input.sleep(input.pollMs);
  }
}
