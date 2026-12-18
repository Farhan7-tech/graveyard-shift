import { describe, expect, it } from "vitest";
import { decide, classifyIssues } from "../../src/gatekeeper/findings.js";
import { createSonarClient, waitForAnalysis, type SonarClient, type SonarIssue, type SonarOutcome, type SonarPullRequest } from "../../src/gatekeeper/sonar.js";

const HEAD = "a".repeat(40);
const PROJECT = "proj";
const TEST_PATH = "src/test/java/p/XGraveyardTest.java";

function client(prs: () => SonarPullRequest[], gate = "OK", issues: SonarIssue[] = []): SonarClient {
  return {
    listPullRequests: () => Promise.resolve(prs()),
    projectStatus: () => Promise.resolve({ status: gate, conditions: [] }),
    openIssues: () => Promise.resolve(issues),
    dashboardUrl: (p, n) => `https://sonar.example/${p}/${n}`,
  };
}

function waiter(c: SonarClient) {
  let clock = 0;
  return waitForAnalysis({ client: c, project: PROJECT, pullRequest: 4, head: HEAD, timeoutMs: 100_000, pollMs: 30_000, now: () => clock, sleep: (ms) => Promise.resolve().then(() => void (clock += ms)) });
}

const pr = (over: Partial<SonarPullRequest> = {}): SonarPullRequest => ({ key: "4", commitSha: HEAD, analysisDate: "2026-01-01T00:00:00+0000", qualityGate: "OK", ...over });

describe("waitForAnalysis", () => {
  it("returns the gate of an analysis of exactly the head", async () => {
    const outcome = await waiter(client(() => [pr()]));
    expect(outcome).toMatchObject({ status: "OK", analysisDate: "2026-01-01T00:00:00+0000", url: "https://sonar.example/proj/4" });
  });

  it("waits through a stale analysis until the head is analysed", async () => {
    let polls = 0;
    const outcome = await waiter(client(() => [pr({ commitSha: (polls += 1) < 3 ? "b".repeat(40) : HEAD })]));
    expect(outcome.status).toBe("OK");
    expect(polls).toBe(3);
  });

  it("never accepts an analysis of another commit: a stale result times out", async () => {
    const outcome = await waiter(client(() => [pr({ commitSha: "b".repeat(40) })]));
    expect(outcome.status).toBe("TIMEOUT");
    expect(outcome.detail).toContain("stale");
  });

  it("reports a pull request SonarQube does not know as missing", async () => {
    const outcome = await waiter(client(() => []));
    expect(outcome.status).toBe("MISSING");
  });

  it("reports an unreadable SonarQube as missing, with the reason", async () => {
    const broken = client(() => []);
    const outcome = await waiter({ ...broken, listPullRequests: () => Promise.reject(new Error("503")) });
    expect(outcome.status).toBe("MISSING");
    expect(outcome.detail).toContain("503");
  });

  it("reports an analysed head without a gate as pending", async () => {
    const outcome = await waiter(client(() => [pr()], "NONE"));
    expect(outcome.status).toBe("PENDING");
  });

  it("returns a failing gate with its issues", async () => {
    const issue: SonarIssue = { key: "i", rule: "java:S1", severity: "MAJOR", component: `${PROJECT}:${TEST_PATH}`, line: 3, message: "fix" };
    const outcome = await waiter(client(() => [pr({ qualityGate: "ERROR" })], "ERROR", [issue]));
    expect(outcome.status).toBe("ERROR");
    expect(outcome.issues).toEqual([issue]);
  });
});

describe("createSonarClient", () => {
  it("reads the public API without credentials", async () => {
    const urls: string[] = [];
    const headers: unknown[] = [];
    const sonar = createSonarClient({
      baseUrl: "https://sonar.example",
      fetch: (url, init) => {
        urls.push(String(url));
        headers.push(init?.headers);
        const body = String(url).includes("project_pull_requests")
          ? { pullRequests: [{ key: "4", commit: { sha: HEAD }, analysisDate: "d", status: { qualityGateStatus: "OK" } }] }
          : { projectStatus: { status: "OK", conditions: [] }, issues: [], paging: { total: 0 } };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      },
    });
    expect(await sonar.listPullRequests("proj")).toEqual([{ key: "4", commitSha: HEAD, analysisDate: "d", qualityGate: "OK" }]);
    expect((await sonar.projectStatus("proj", 4)).status).toBe("OK");
    expect(await sonar.openIssues("proj", 4)).toEqual([]);
    expect(urls[0]).toBe("https://sonar.example/api/project_pull_requests/list?project=proj");
    expect(urls[1]).toContain("/api/qualitygates/project_status?projectKey=proj&pullRequest=4");
    expect(urls[2]).toContain("/api/issues/search?componentKeys=proj&pullRequest=4&resolved=false");
    expect(JSON.stringify(headers)).not.toMatch(/authorization/i);
  });
});

const issue = (component: string): SonarIssue => ({ key: "k", rule: "java:S2", severity: "MINOR", component, line: 7, message: "m" });

function outcome(status: "OK" | "ERROR", issues: SonarIssue[]): SonarOutcome {
  return { status, analysisDate: "d", url: "u", conditions: [{ metric: "new_violations", status: "ERROR", actual: "2", threshold: "0" }], issues, detail: null };
}

describe("classification and decision", () => {
  it("is actionable only when the component is the class's test file", () => {
    const own = issue(`${PROJECT}:${TEST_PATH}`);
    const other = issue(`${PROJECT}:src/main/java/p/X.java`);
    expect(classifyIssues([own, other], PROJECT, TEST_PATH)).toEqual({ actionable: [own], other: [other] });
  });

  it("goes to one correction round for an actionable finding, passing gate or not", () => {
    const own = issue(`${PROJECT}:${TEST_PATH}`);
    expect(decide(1, outcome("ERROR", [own]), PROJECT, TEST_PATH).next).toBe("correct");
    expect(decide(1, outcome("OK", [own]), PROJECT, TEST_PATH).next).toBe("correct");
  });

  it("holds the batch when the gate fails for a cause outside the test file (nothing is manufactured)", () => {
    const decision = decide(1, outcome("ERROR", [issue(`${PROJECT}:src/main/java/p/X.java`)]), PROJECT, TEST_PATH);
    expect(decision).toMatchObject({ next: "conclude" });
    expect(decision.next === "conclude" && decision.blocker).toContain("unclear");
  });

  it("passes a passing gate without actionable findings", () => {
    expect(decide(1, outcome("OK", []), PROJECT, TEST_PATH).next).toBe("externalize");
  });

  it("allows no second correction round", () => {
    const own = issue(`${PROJECT}:${TEST_PATH}`);
    expect(decide(2, outcome("ERROR", [own]), PROJECT, TEST_PATH).next).toBe("conclude");
    expect(decide(2, outcome("OK", []), PROJECT, TEST_PATH).next).toBe("externalize");
  });
});
