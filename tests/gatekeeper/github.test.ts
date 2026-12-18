import { describe, expect, it } from "vitest";
import { gatekeeperConfig, type GatekeeperConfig } from "../../src/gatekeeper/config.js";
import { assertSafeFork, createGithubClient, type RepoInfo } from "../../src/gatekeeper/github.js";
import { GatekeeperError } from "../../src/gatekeeper/types.js";
import { parseTargetConfig } from "../../src/pit/target.js";

const TARGET = {
  repository: "https://github.com/Farhan7-tech/commons-validator",
  upstream: "https://github.com/apache/commons-validator",
  baseCommit: "75d197070fe8e640b02518065ca4d2ee997df575",
  pitVersion: "1.31.0",
  pitJunit5PluginVersion: "1.2.3",
  commonsTextVersion: "1.14.0",
  commonsLang3Version: "3.18.0",
  threads: 2,
  fullMutationMatrix: true,
  mutators: "DEFAULTS",
  targetTests: "org.apache.commons.validator.routines.*",
  targetClasses: ["org.apache.commons.validator.routines.ISBNValidator"],
  gatekeeper: { defaultBranch: "master", sonarProject: "Farhan7-tech_commons-validator", sonarOrganization: "farhan7-tech" },
};

const config = (): GatekeeperConfig => gatekeeperConfig(parseTargetConfig(TARGET));

const FORK: RepoInfo = {
  fullName: "Farhan7-tech/commons-validator",
  ownerLogin: "Farhan7-tech",
  fork: true,
  parentFullName: "apache/commons-validator",
  defaultBranch: "master",
};

describe("gatekeeperConfig", () => {
  it("reads the fork and its upstream from config/target.json", () => {
    expect(config()).toMatchObject({ owner: "Farhan7-tech", repo: "commons-validator", upstreamFullName: "apache/commons-validator", defaultBranch: "master" });
  });

  it("refuses a target whose publication repository is the upstream", () => {
    const upstream = parseTargetConfig({ ...TARGET, repository: TARGET.upstream });
    expect(() => gatekeeperConfig(upstream)).toThrow(GatekeeperError);
  });

  it("refuses a repository of the apache organization", () => {
    const apache = parseTargetConfig({ ...TARGET, repository: "https://github.com/apache/other" });
    expect(() => gatekeeperConfig(apache)).toThrow(/apache/);
  });

  it("needs the gatekeeper block", () => {
    const { gatekeeper: _unused, ...rest } = TARGET;
    expect(() => gatekeeperConfig(parseTargetConfig(rest))).toThrow(/gatekeeper/);
  });
});

describe("assertSafeFork", () => {
  it("accepts the configured fork", () => {
    expect(() => assertSafeFork(FORK, config())).not.toThrow();
  });

  it.each([
    ["the upstream itself", { ...FORK, fullName: "apache/commons-validator", ownerLogin: "apache", fork: false, parentFullName: null }],
    ["a repository that is not a fork", { ...FORK, fork: false, parentFullName: null }],
    ["a fork of something else", { ...FORK, parentFullName: "someone/else" }],
    ["another owner", { ...FORK, fullName: "Mallory/commons-validator", ownerLogin: "Mallory" }],
    ["an apache-owned fork", { ...FORK, fullName: "apache/commons-validator", ownerLogin: "apache" }],
    ["another default branch", { ...FORK, defaultBranch: "develop" }],
  ])("refuses %s", (_label, info) => {
    expect(() => assertSafeFork(info as RepoInfo, config())).toThrow(GatekeeperError);
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const PR_JSON = {
  number: 3,
  html_url: "https://github.com/Farhan7-tech/commons-validator/pull/3",
  state: "open",
  draft: true,
  title: "t",
  body: "b",
  base: { ref: "master", repo: { full_name: "Farhan7-tech/commons-validator" } },
  head: { ref: "graveyard/c/X-1" },
};

describe("createGithubClient", () => {
  it("only talks to the fork, with the token in the header and nowhere else", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const token = `ghp_${"a".repeat(36)}`;
    const client = createGithubClient({
      config: config(),
      token,
      fetch: (url, init) => {
        seen.push({ url: String(url), init: init ?? {} });
        if (String(url).includes("/git/ref/")) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
        if (init?.method === "POST") return Promise.resolve(jsonResponse(201, PR_JSON));
        return Promise.resolve(jsonResponse(200, init?.method === "PATCH" ? PR_JSON : []));
      },
    });
    expect(await client.getBranchSha("graveyard/c/X-1")).toBeUndefined();
    expect(await client.findPullRequest("graveyard/c/X-1")).toBeUndefined();
    const pr = await client.createDraftPullRequest({ title: "t", body: "b", branch: "graveyard/c/X-1", base: "master" });
    await client.updatePullRequest(pr.number, { title: "t2", body: "b2" });
    expect(seen).toHaveLength(4);
    for (const call of seen) {
      expect(call.url.startsWith("https://api.github.com/repos/Farhan7-tech/commons-validator")).toBe(true);
      expect(call.url).not.toContain(token);
      expect(call.url).not.toMatch(/apache/);
      expect((call.init.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${token}`);
    }
    const post = seen.find((c) => c.init.method === "POST");
    expect(JSON.parse(String(post?.init.body))).toEqual({ title: "t", body: "b", head: "graveyard/c/X-1", base: "master", draft: true, maintainer_can_modify: false });
    // No merge, no delete: the client has no such call.
    expect(seen.map((c) => c.init.method)).toEqual(["GET", "GET", "POST", "PATCH"]);
  });

  it("does not leak the token through an error", async () => {
    const token = `ghp_${"b".repeat(36)}`;
    const client = createGithubClient({ config: config(), token, fetch: () => Promise.resolve(jsonResponse(401, { message: `Bad credentials ${token}` })) });
    const error = (await client.getRepo().catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(token);
  });

  it("prefers an open pull request for the head branch", async () => {
    const closed = { ...PR_JSON, number: 1, state: "closed" };
    const client = createGithubClient({ config: config(), token: "t", fetch: () => Promise.resolve(jsonResponse(200, [closed, PR_JSON])) });
    expect((await client.findPullRequest("graveyard/c/X-1"))?.number).toBe(3);
  });
});
