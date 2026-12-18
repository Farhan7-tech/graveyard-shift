import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { certificateIdOf, parseCertificate, sha256Of, type CertificateFile } from "../../src/certificate/certificate.js";
import { gatekeeperConfig, type GatekeeperConfig } from "../../src/gatekeeper/config.js";
import { branchName } from "../../src/gatekeeper/plan.js";
import { buildPlan } from "../../src/pipeline/plan.js";
import { GithubError } from "../../src/gatekeeper/github.js";
import { ASKPASS_TOKEN_VARIABLE, type RunGitFn } from "../../src/gatekeeper/publisher.js";
import { isRetryablePublicationText } from "../../src/gatekeeper/retry.js";
import { classFileStem } from "../../src/gatekeeper/summary.js";
import { readRunLog } from "../../src/workflow/coordinator.js";
import { runGatekeeper, type GatekeeperOptions, type GatekeeperRun } from "../../src/gatekeeper/run.js";
import type { SonarIssue } from "../../src/gatekeeper/sonar.js";
import { GatekeeperError, type GatekeeperSummary, type GatekeeperSummaryClass } from "../../src/gatekeeper/types.js";
import type { FixedInputs } from "../../src/pipeline/config.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { git, makeTempDir, removeDir } from "../helpers/fixture.js";
import { baselineXml, BASELINE_TESTS, CLASS_NAME, CONTENT_A, CONTENT_B, keyOfIndex, makeHarness, type Harness, type HarnessConfig } from "../pipeline/harness.js";
import { FAILING, FakeGithub, FakeRemote, FakeSonar, PASSING, fakeClock, type SonarScript } from "./fakes.js";

// Every run makes real git worktrees and plumbing commits.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const TOKEN = `github_pat_${"q".repeat(40)}`;
const TEST_PATH = "src/test/java/org/apache/commons/validator/routines/ISBNValidatorGraveyardTest.java";
const PROJECT = "example_validator";
const FIXED_CONTENT = CONTENT_B.replace("    @Test\n    void thirdCase()", "    // tidied\n    @Test\n    void thirdCase()");

let root: string;
let h: Harness;
let remote: FakeRemote;
let github: FakeGithub;
let sonar: FakeSonar;
let clock: ReturnType<typeof fakeClock>;
let config: GatekeeperConfig;

beforeEach(() => {
  root = makeTempDir("gatekeeper");
  clock = fakeClock();
});
afterEach(() => removeDir(root));

function need<T>(value: T | null | undefined, what: string): T {
  if (value === undefined || value === null) throw new Error(`the harness has no ${what}`);
  return value;
}

/** The crew accepts two tests of the same class (two commits, one on top of the other). */
async function crew(over: Partial<HarnessConfig> = {}, script?: SonarScript): Promise<void> {
  h = makeHarness(root, { kills: [[5, 1], [5, 1, 3]], contents: [CONTENT_A, CONTENT_B, FIXED_CONTENT], ...over });
  await h.run({ limit: 2 });
  config = gatekeeperConfig(fixedOf().target);
  remote = new FakeRemote(root, h.repo);
  github = new FakeGithub(remote, config);
  sonar = new FakeSonar(github, script ?? { gate: () => PASSING, issues: () => [] });
}

function fixedOf(): FixedInputs {
  const fixed = need(h.options().fixed, "fixed inputs");
  return {
    ...fixed,
    target: {
      ...fixed.target,
      repository: "https://github.com/example/validator",
      upstream: "https://github.com/apache/validator",
      gatekeeper: { defaultBranch: "master", sonarProject: PROJECT, sonarOrganization: "example" },
    },
  };
}

function options(extra: Partial<GatekeeperOptions> = {}): GatekeeperOptions {
  const o = h.options();
  return {
    stateDir: h.stateDir,
    workRoot: h.root,
    targetRepo: h.repo,
    baseline: "baseline.xml",
    baselineTests: BASELINE_TESTS,
    fixed: fixedOf(),
    runPhase: need(o.runPhase, "runPhase"),
    tirionRunner: need(o.tirionRunner, "tirionRunner"),
    providers: need(o.providers, "providers"),
    corpus: need(o.corpus, "corpus"),
    userSettingsPath: need(o.userSettingsPath, "settings"),
    tirionPath: need(o.tirionPath, "tirion"),
    env: { ...o.env, GITHUB_TOKEN: TOKEN },
    isProcessAlive: () => false,
    now: clock.now,
    sleep: clock.sleep,
    github,
    sonar,
    remoteOverride: remote.bare,
    gitRun: remote.run,
    sonarTimeoutMs: 120_000,
    sonarPollMs: 30_000,
    ...extra,
  };
}

function summaryOf(run: GatekeeperRun): GatekeeperSummaryClass {
  const summary = need(run.summary, "summary");
  expect(summary.classes).toHaveLength(1);
  return need(summary.classes[0], "class entry");
}

function certificate(summaryDir: string): CertificateFile {
  const parsed = parseCertificate(JSON.parse(readFileSync(join(h.stateDir, summaryDir, "certificate.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function certificateDirs(): string[] {
  return readdirSync(join(h.stateDir, "certificates")).sort();
}

function acceptedCommits(): string[] {
  const store = OutcomesStore.open(join(h.stateDir, "ledger.sqlite"), { readOnly: true });
  try {
    return store.acceptedTests("camp1").map((t) => t.commit);
  } finally {
    store.close();
  }
}

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? allFiles(path) : [path];
  });
}

const ownIssue = (message: string): SonarIssue => ({ key: "AX1", rule: "java:S5778", severity: "MAJOR", component: `${PROJECT}:${TEST_PATH}`, line: 12, message });

describe("the accept path", () => {
  it("publishes one draft PR per class, waits for SonarQube on the exact head and records the external block", async () => {
    await crew();
    const commits = acceptedCommits();
    expect(commits).toHaveLength(2);
    const [first, head] = commits as [string, string];
    const run = await runGatekeeper(options());

    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    const entry = summaryOf(run);
    expect(entry.class).toBe("ISBNValidator");
    expect(entry.className).toBe(CLASS_NAME);
    expect(readdirSync(join(h.stateDir, "gatekeeper", "classes"))).toEqual([`${classFileStem(CLASS_NAME)}.json`]);
    expect(entry.branch).toBe(branchName("camp1", h.baseCommit, CLASS_NAME));
    expect(entry.branch).toMatch(/^graveyard\/camp1\/ISBNValidator-[0-9a-f]{8}$/);
    expect(entry.head).toBe(head);
    expect(entry.blocker).toBeNull();
    expect(entry.correctionRounds).toBe(0);
    expect(entry.pr).toEqual({ number: 1, url: "https://github.com/example/validator/pull/1" });
    expect(entry.sonar).toMatchObject({ status: "OK", analysisDate: "2026-01-02T03:04:05+0000" });

    // Pushed exactly the class head, as a new branch; one draft PR into the fork's own default branch.
    expect(remote.branchSha(entry.branch)).toBe(head);
    expect(remote.pushes).toHaveLength(1);
    expect(github.created).toBe(1);
    expect(github.prs).toHaveLength(1);
    const pr = need(github.prs[0], "pull request");
    expect(pr).toMatchObject({ draft: true, baseRepo: "example/validator", baseRef: "master", headRef: entry.branch });
    expect(pr.title).toBe("Graveyard Shift: ISBNValidator tests (3 verified kills)");
    expect(pr.body).toContain("Generated by an autonomous crew. Draft. Never merged automatically.");
    expect(pr.body).toContain("--name gs-verify-pit");
    for (const key of [1, 3, 5].map(keyOfIndex)) expect(pr.body).toContain(key);
    // The recheck at the head credits the kills to the newest method of the file (the harness's PIT does).
    expect(pr.body).toContain("ISBNValidatorGraveyardTest.thirdCase()");
    // The local clone keeps the head reachable on the same branch name; nothing was checked out.
    expect(git(h.repo, ["rev-parse", `refs/heads/${entry.branch}`])).toBe(head);

    // The first item's certificate was reissued at the head; the old one stays and is linked as superseded.
    const byItem = entry.certificates;
    expect(byItem).toHaveLength(3);
    const finals = byItem.filter((c) => c.current);
    expect(finals).toHaveLength(2);
    const reissued = need(finals.find((c) => c.supersedes !== null), "reissued certificate");
    const old = need(byItem.find((c) => c.id === reissued.supersedes), "superseded certificate");
    expect(old.current).toBe(false);
    expect(certificateDirs()).toHaveLength(3);

    for (const c of finals) {
      const dir = certificateDirs().find((d) => certificate(`certificates/${d}`).certificate_id === c.id);
      const doc = certificate(`certificates/${need(dir, "certificate directory")}`);
      // The id never changed; the body still hashes to it; the external block says what SonarQube found.
      expect(certificateIdOf(doc.body)).toBe(c.id);
      expect(doc.body.target.finalCandidateCommit).toBe(head);
      expect(doc.external).toMatchObject({ state: "recorded", sonarProject: PROJECT, pullRequest: 1, head, status: "OK", analysis: "2026-01-02T03:04:05+0000" });
      expect(doc.provisional).toBe(false);
    }
    const oldDir = certificateDirs().find((d) => certificate(`certificates/${d}`).certificate_id === old.id);
    const oldDoc = certificate(`certificates/${need(oldDir, "old certificate directory")}`);
    expect(oldDoc.body.target.finalCandidateCommit).toBe(first);
    expect(oldDoc.external.state).toBe("unavailable");
    expect(oldDoc.provisional).toBe(true);

    // The summary file is the schema the Gazette reads.
    const file = JSON.parse(readFileSync(join(h.stateDir, "gatekeeper", "summary.json"), "utf8")) as GatekeeperSummary;
    expect(file.schema).toBe("gs.gatekeeper.v1");
    expect(file.campaign).toBe("camp1");
    expect(Object.keys(file).sort()).toEqual(["campaign", "classes", "generatedAt", "schema"]);
    expect(Object.keys(need(file.classes[0], "entry")).sort()).toEqual(["blocker", "branch", "certificates", "class", "className", "correctionRounds", "head", "pr", "sonar"]);
    expect(Object.keys(need(need(file.classes[0], "entry").certificates[0], "certificate")).sort()).toEqual(["current", "id", "supersedes"]);
    expect(file.generatedAt).toBe(new Date(file.generatedAt).toISOString());
  });

  it("never lets the token reach argv, a file, the log or the clone; it is only in the askpass variable", async () => {
    await crew();
    await runGatekeeper(options());
    const push = need(remote.pushes[0], "push");
    for (const call of remote.calls) expect(call.args.join(" ")).not.toContain(TOKEN);
    expect(Object.entries(push.env ?? {}).filter(([, v]) => v === TOKEN).map(([k]) => k)).toEqual([ASKPASS_TOKEN_VARIABLE]);
    expect(push.env?.["GIT_ASKPASS"]).toContain(join(h.stateDir, "gatekeeper", "askpass"));
    expect(Object.values(process.env)).not.toContain(TOKEN);
    for (const file of allFiles(h.stateDir)) expect(readFileSync(file).includes(TOKEN), file).toBe(false);
    expect(readFileSync(join(h.repo, ".git", "config"), "utf8")).not.toContain(TOKEN);
    // Hooks are off for every Git call.
    expect(remote.calls.length).toBeGreaterThan(0);
  });

  it("finishes without doing anything when run again", async () => {
    await crew();
    await runGatekeeper(options());
    const again = await runGatekeeper(options());
    expect(again.campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);
    expect(remote.pushes).toHaveLength(1);
    expect(github.created).toBe(1);
    expect(summaryOf(again).sonar.status).toBe("OK");
  });

  it("--dry-run reads the fork and prints the plan; it pushes and opens nothing", async () => {
    await crew();
    const lines: string[] = [];
    const run = await runGatekeeper(options({ dryRun: true, out: (l) => lines.push(l) }));
    expect(run.dryRun).toEqual([
      { class: "ISBNValidator", branch: branchName("camp1", h.baseCommit, CLASS_NAME), head: acceptedCommits()[1], items: 2, problem: null, remoteBranch: null, pullRequest: null },
    ]);
    expect(lines.join("\n")).toContain("example/validator");
    expect(remote.pushes).toHaveLength(0);
    expect(github.created).toBe(0);
  });
});

describe("safety", () => {
  it("refuses the upstream before anything else happens", async () => {
    await crew();
    github.info = { fullName: "apache/validator", ownerLogin: "apache", fork: false, parentFullName: null, defaultBranch: "master" };
    await expect(runGatekeeper(options())).rejects.toThrow(GatekeeperError);
    expect(remote.pushes).toHaveLength(0);
    expect(github.prs).toHaveLength(0);
    expect(github.created).toBe(0);
  });

  it("refuses a repository that is not a fork of the configured upstream", async () => {
    await crew();
    github.info = { ...github.info, parentFullName: "someone/else" };
    await expect(runGatekeeper(options())).rejects.toThrow(/not a fork of apache\/validator/);
    expect(remote.pushes).toHaveLength(0);
  });

  it("refuses a target configuration other than the one pinned to the campaign, before anything happens", async () => {
    await crew();
    const other = { ...fixedOf(), targetConfig: { name: "target-campaign.json", sha256: "b".repeat(64) } };
    await expect(runGatekeeper(options({ fixed: other }))).rejects.toThrow(/pinned to --target-config target.json/);
    expect(remote.pushes).toHaveLength(0);
    expect(github.created).toBe(0);
  });

  it("holds the class when the branch on the fork is not an ancestor of the head: no force push", async () => {
    await crew();
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    // Someone else's commit sits on the fork's branch.
    git(h.repo, ["checkout", "--quiet", "--detach", h.baseCommit]);
    git(h.repo, ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "foreign"]);
    const foreign = git(h.repo, ["rev-parse", "HEAD"]);
    git(remote.bare, ["update-ref", `refs/heads/${branch}`, foreign]);
    const run = await runGatekeeper(options());
    const entry = summaryOf(run);
    expect(entry.blocker).toContain("not an ancestor");
    expect(remote.branchSha(branch)).toBe(foreign);
    expect(remote.pushes).toHaveLength(0);
    expect(github.created).toBe(0);
  });
});

describe("reconciling before acting", () => {
  it("reuses an existing PR of the branch and only updates its title and body", async () => {
    await crew();
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    github.prs.push({
      number: 7,
      url: "https://github.com/example/validator/pull/7",
      state: "open",
      merged: false,
      draft: true,
      title: "old title",
      body: "old body",
      baseRepo: "example/validator",
      baseRef: "master",
      headRef: branch,
    });
    const run = await runGatekeeper(options());
    expect(summaryOf(run).pr?.number).toBe(7);
    expect(github.created).toBe(0);
    expect(github.updated).toBe(1);
    expect(github.prs).toHaveLength(1);
    expect(need(github.prs[0], "pr").title).toContain("3 verified kills");
  });

  it("does not reopen or duplicate a closed PR", async () => {
    await crew();
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    github.prs.push({ number: 2, url: "u", state: "closed", merged: false, draft: true, title: "t", body: "b", baseRepo: "example/validator", baseRef: "master", headRef: branch });
    const entry = summaryOf(await runGatekeeper(options()));
    expect(entry.blocker).toContain("closed");
    expect(github.created).toBe(0);
    expect(github.prs).toHaveLength(1);
  });

  it("resumes after a crash between the push and the PR creation without duplicates", async () => {
    await crew();
    github.crashBeforeCreate = true;
    const first = await runGatekeeper(options());
    expect(first.campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    expect(remote.branchSha(branch)).toBe(acceptedCommits()[1]);
    expect(github.prs).toHaveLength(0);
    expect(remote.pushes).toHaveLength(1);

    const second = await runGatekeeper(options());
    expect(second.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(github.prs).toHaveLength(1);
    expect(github.created).toBe(1);
    // The branch was already at the head: no second push.
    expect(remote.pushes).toHaveLength(1);
    expect(summaryOf(second).sonar.status).toBe("OK");
    // The recheck was not repeated either.
    expect(h.calls.phases["pit"]).toBe(3);
  });

  it("reuses a PR that was created just before a crash", async () => {
    await crew();
    github.crashAfterCreate = true;
    const first = await runGatekeeper(options());
    expect(first.campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    expect(github.prs).toHaveLength(1);
    const second = await runGatekeeper(options());
    expect(second.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(github.created).toBe(1);
    expect(github.prs).toHaveLength(1);
    expect(summaryOf(second).pr?.number).toBe(1);
  });
});

const FORBIDDEN = [
  "remote: Permission to example/validator.git denied to bot.",
  "fatal: unable to access 'https://github.com/example/validator.git/': The requested URL returned error: 403",
].join("\n");

/** The fork's Git remote, refusing every push with HTTP 403 while `gate.denied` is set (a token without Contents write). */
function denyPushes(gate: { denied: boolean }): RunGitFn {
  return (repo, hooks, args, opts) =>
    gate.denied && args.includes("push") && !args.includes("--dry-run") ? Promise.resolve({ code: 128, stdout: "", stderr: FORBIDDEN }) : remote.run(repo, hooks, args, opts);
}

describe("retryable publication failures", () => {
  it("a 403 on the push fails the class; the next run publishes once, without a duplicate branch or PR", async () => {
    await crew();
    const gate = { denied: true };
    const first = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    expect(first.campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    const failed = summaryOf(first);
    expect(failed.blocker).toContain("Publication attempt 1 of 3 failed");
    expect(failed.blocker).toContain("403");
    expect(failed.pr).toBeNull();
    expect(remote.pushes).toHaveLength(0);
    expect(github.prs).toHaveLength(0);

    gate.denied = false;
    const second = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    expect(second.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(summaryOf(second)).toMatchObject({ blocker: null, pr: { number: 1 }, sonar: { status: "OK" } });
    expect(remote.pushes).toHaveLength(1);
    expect(github.created).toBe(1);
    expect(github.prs).toHaveLength(1);
    // The recheck and the certificates were not repeated.
    expect(h.calls.phases["pit"]).toBe(3);
    expect(certificateDirs()).toHaveLength(3);

    const third = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    expect(third.campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);
    expect(github.created).toBe(1);
    expect(remote.pushes).toHaveLength(1);
  });

  it("a network error and an HTTP 5xx from GitHub are retried too", async () => {
    await crew();
    const real = github.findPullRequest.bind(github);
    let down = 2;
    github.findPullRequest = (branch) => {
      if (down > 0) {
        down -= 1;
        return Promise.reject(down === 1 ? new GithubError("GitHub GET /pulls answered 502: Bad Gateway", 502) : new TypeError("fetch failed"));
      }
      return real(branch);
    };
    expect((await runGatekeeper(options())).campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    expect((await runGatekeeper(options())).campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    const done = await runGatekeeper(options());
    expect(done.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(summaryOf(done).blocker).toBeNull();
    expect(github.created).toBe(1);
    expect(remote.pushes).toHaveLength(1);
  });

  it("stops after 3 failed attempts across runs with a blocker that says so; --retry-class then re-opens it once the cause is fixed", async () => {
    await crew();
    const gate = { denied: true };
    for (const expected of ["failed", "failed"]) {
      const run = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
      expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual([expected]);
    }
    const last = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    expect(last.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    const blocked = summaryOf(last);
    expect(blocked.blocker).toContain("failed 3 times");
    expect(blocked.blocker).toContain("not retried automatically");
    expect(blocked.blocker).toContain("403");

    // A further run does not try again.
    const idle = await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    expect(idle.campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);
    expect(github.prs).toHaveLength(0);
    expect(remote.pushes).toHaveLength(0);

    // The owner fixed the token: only the publication is repeated.
    gate.denied = false;
    const retry = await runGatekeeper(options({ gitRun: denyPushes(gate), retryClass: CLASS_NAME }));
    expect(retry.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(summaryOf(retry)).toMatchObject({ blocker: null, pr: { number: 1 }, sonar: { status: "OK" } });
    expect(remote.pushes).toHaveLength(1);
    expect(github.created).toBe(1);
    expect(h.calls.phases["pit"]).toBe(3);
    expect(certificateDirs()).toHaveLength(3);
    const logged = readRunLog(h.stateDir).records.filter((r) => r.event === "gatekeeper.retry_class");
    expect(logged).toHaveLength(1);
    expect(String(logged[0]?.["blocker"])).toContain("failed 3 times");

    // Nothing left to retry now.
    await expect(runGatekeeper(options({ retryClass: "ISBNValidator" }))).rejects.toThrow(/no recorded blocker/);
  });

  it("--retry-class refuses a class that already has a branch on the fork", async () => {
    await crew();
    const gate = { denied: true };
    for (let i = 0; i < 3; i += 1) await runGatekeeper(options({ gitRun: denyPushes(gate) }));
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    git(remote.bare, ["update-ref", `refs/heads/${branch}`, acceptedCommits()[1] ?? ""]);
    await expect(runGatekeeper(options({ retryClass: "ISBNValidator", leaseTtlMs: 500 }))).rejects.toThrow(/already exists on the fork/);
    expect(github.created).toBe(0);
  });

  it("a policy refusal stays a blocker, is not retried, and --retry-class refuses it", async () => {
    await crew();
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    git(h.repo, ["checkout", "--quiet", "--detach", h.baseCommit]);
    git(h.repo, ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "foreign"]);
    const foreign = git(h.repo, ["rev-parse", "HEAD"]);
    git(remote.bare, ["update-ref", `refs/heads/${branch}`, foreign]);
    const run = await runGatekeeper(options());
    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(summaryOf(run).blocker).toContain("not an ancestor");
    expect((await runGatekeeper(options())).campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);

    await expect(runGatekeeper(options({ retryClass: "ISBNValidator", leaseTtlMs: 500 }))).rejects.toThrow(/not a retryable publication failure/);
    expect(remote.branchSha(branch)).toBe(foreign);
    expect(remote.pushes).toHaveLength(0);
    expect(github.created).toBe(0);
  });

  it("--retry-class refuses an unknown class and --dry-run", async () => {
    await crew();
    await expect(runGatekeeper(options({ retryClass: "Nope", leaseTtlMs: 500 }))).rejects.toThrow(/no recorded state/);
    await expect(runGatekeeper(options({ retryClass: "ISBNValidator", dryRun: true }))).rejects.toThrow(/--dry-run/);
  });
});

describe("classifying publication failures", () => {
  it.each([
    ["git push of b failed (exit 128): remote: Permission to x/y.git denied to bot. fatal: unable to access 'u': The requested URL returned error: 403", true],
    ["git push of b failed (exit 128): fatal: Authentication failed for 'https://github.com/x/y.git/'", true],
    ["GitHub POST /repos/x/y/pulls answered 401: Bad credentials", true],
    ["GitHub POST /repos/x/y/pulls answered 503: unavailable", true],
    ["git push of b failed (exit 128): fatal: unable to access 'u': Could not resolve host: github.com", true],
    ["fetch failed", true],
    ["The operation was aborted due to timeout", true],
    ["git push of b failed (exit 1): ! [rejected] (non-fast-forward)", false],
    ["b on the fork is at a, which is not an ancestor of the class head c; refusing to force-push.", false],
    ["Refusing to publish to apache/validator: it is the upstream project or an apache repository.", false],
    ["Refusing to push the unexpected branch name \"main\".", false],
    ["Pull request #2 targets apache/validator:master, not example/validator:master.", false],
    ["GitHub POST /repos/x/y/pulls answered 422: Validation Failed", false],
    ["recheck at the class head: the verifier rejected the class test file at pit", false],
  ])("%s -> retryable: %s", (text, expected) => {
    expect(isRetryablePublicationText(text)).toBe(expected);
  });
});

describe("SonarQube on the exact head", () => {
  it("blocks on a stale analysis, records it, and never writes the external block", async () => {
    await crew();
    sonar.stale = true;
    const run = await runGatekeeper(options());
    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    const entry = summaryOf(run);
    expect(entry.sonar.status).toBe("TIMEOUT");
    expect(entry.blocker).toContain("stale");
    expect(entry.pr?.number).toBe(1);
    // Polled every 30 s until the timeout.
    expect(clock.ticks()).toBeGreaterThanOrEqual(3);
    for (const dir of certificateDirs()) {
      const doc = certificate(`certificates/${dir}`);
      expect(doc.external.state).toBe("unavailable");
      expect(doc.provisional).toBe(true);
    }

    // SonarQube catches up: the next run waits again at that step only and finishes.
    sonar.stale = false;
    const again = await runGatekeeper(options());
    expect(again.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(summaryOf(again)).toMatchObject({ blocker: null, sonar: { status: "OK" } });
    expect(remote.pushes).toHaveLength(1);
    expect(github.created).toBe(1);
  });

  it("records a missing analysis as MISSING", async () => {
    await crew();
    sonar.listPullRequests = () => Promise.resolve([]);
    const entry = summaryOf(await runGatekeeper(options()));
    expect(entry.sonar.status).toBe("MISSING");
    expect(entry.blocker).toContain("no SonarQube analysis");
  });

  it("holds the batch when the gate fails for a cause outside the class's test file", async () => {
    await crew({}, { gate: () => FAILING, issues: () => [{ ...ownIssue("elsewhere"), component: `${PROJECT}:src/main/java/Other.java` }] });
    const run = await runGatekeeper(options());
    const entry = summaryOf(run);
    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(entry.sonar.status).toBe("ERROR");
    expect(entry.blocker).toContain("cause is unclear");
    expect(entry.correctionRounds).toBe(0);
    expect(h.calls.writer).toBe(2);
    for (const dir of certificateDirs()) expect(certificate(`certificates/${dir}`).external.state).toBe("unavailable");
  });
});

/** The class state file the Gatekeeper keeps for the harness's class. */
function classBlocker(run: GatekeeperRun): string | null {
  return summaryOf(run).blocker;
}

/** The head's PIT report without the entry of one mutation (by its index), as if PIT had not reported it. */
function withoutMutation(runPhase: NonNullable<GatekeeperOptions["runPhase"]>, index: number, fromPitCall: number): NonNullable<GatekeeperOptions["runPhase"]> {
  let pits = 0;
  return async (input) => {
    const result = await runPhase(input);
    if (input.phase !== "pit") return result;
    pits += 1;
    if (result.kind !== "completed" || pits < fromPitCall) return result;
    const files = result.files.map((f) => {
      if (f.path !== "pit/mutations.xml") return f;
      const text = f.data.toString("utf8").replace(new RegExp(`<mutation [^\\n]*<index>${index}</index>[^\\n]*</mutation>\\n?`), "");
      expect(text).not.toBe(f.data.toString("utf8"));
      return { ...f, data: Buffer.from(text, "utf8"), sha256: sha256Of(text) };
    });
    return { ...result, files };
  };
}

const reissuedDirs = (): string[] => certificateDirs().filter((d) => /-[0-9a-f]{8}$/.test(d));

/** The body of the certificate with this id. */
function bodyOf(id: string): CertificateFile["body"] {
  const dir = need(certificateDirs().find((d) => certificate(`certificates/${d}`).certificate_id === id), "certificate directory");
  return certificate(`certificates/${dir}`).body;
}

/** The cluster whose mutations include the one at this index of the harness's baseline. */
function clusterIdOf(index: number): string {
  const plan = buildPlan(baselineXml(), "camp1", { classes: [] });
  return need(plan.all.find((p) => p.cluster.mutations.some((m) => m.key === keyOfIndex(index)))?.cluster.id, "cluster");
}

/**
 * Two accepted tests of one class, the first for the cluster {1, 3} and the second for {5}. `kills` lists what each PIT
 * call reports: the first item's verification, the second item's, then the Gatekeeper's recheck.
 */
async function crewWithSurvivor(kills: number[][]): Promise<void> {
  h = makeHarness(root, { kills, contents: [CONTENT_A, CONTENT_B, FIXED_CONTENT] });
  await h.run({ cluster: clusterIdOf(1) });
  await h.run({ cluster: clusterIdOf(5) });
  config = gatekeeperConfig(fixedOf().target);
  remote = new FakeRemote(root, h.repo);
  github = new FakeGithub(remote, config);
  sonar = new FakeSonar(github, { gate: () => PASSING, issues: () => [] });
}

describe("the class recheck keeps the head outcome of every original cluster member", () => {
  // The first item kills mutation 1 only (mutation 3, its cluster's other member, stays SURVIVED); the second kills 5.
  const KILLS = [[1], [1, 5], [1, 5]];

  it("reissues the older certificate at the head and keeps the unchanged survivor in `remaining` with its real outcome", async () => {
    await crewWithSurvivor(KILLS);
    expect(acceptedCommits()).toHaveLength(2);
    const run = await runGatekeeper(options());
    const entry = summaryOf(run);
    expect(entry.blocker).toBeNull();
    expect(h.calls.phases["pit"]).toBe(3);
    const finals = entry.certificates.filter((c) => c.current);
    expect(finals).toHaveLength(2);
    expect(reissuedDirs()).toHaveLength(1);
    const bodies = finals.map((c) => bodyOf(c.id));
    for (const body of bodies) expect(body.target.finalCandidateCommit).toBe(entry.head);
    const first = need(bodies.find((b) => b.cluster.id === clusterIdOf(1)), "certificate of the first item");
    expect(first.claimed.map((m) => m.key)).toEqual([keyOfIndex(1)]);
    expect(first.remaining).toHaveLength(1);
    expect(first.remaining[0]).toMatchObject({ key: keyOfIndex(3), before: "SURVIVED", after: "SURVIVED" });
  });

  it("keeps the old certificate, marked not current, and links the new one to it by full id", async () => {
    await crewWithSurvivor(KILLS);
    const entry = summaryOf(await runGatekeeper(options()));
    expect(entry.blocker).toBeNull();
    expect(entry.certificates).toHaveLength(3);
    const reissued = need(entry.certificates.find((c) => c.supersedes !== null), "reissued certificate");
    const old = need(entry.certificates.find((c) => c.id === reissued.supersedes), "superseded certificate");
    expect(old.current).toBe(false);
    expect(reissued.current).toBe(true);
    expect(old.id).toMatch(/^[0-9a-f]{64}$/);
    expect(certificateDirs()).toHaveLength(3);
    expect(reissued.id).not.toBe(old.id);
    expect(bodyOf(old.id).target.finalCandidateCommit).toBe(acceptedCommits()[0]);
    expect(bodyOf(reissued.id).target.finalCandidateCommit).toBe(entry.head);
  });

  it("records an additional kill at the head as additional, never as claimed", async () => {
    // Mutation 2 (outside both clusters) is killed by the first test already; it is killed at the head too.
    await crewWithSurvivor([[1, 2], [1, 2, 5], [1, 2, 5]]);
    const entry = summaryOf(await runGatekeeper(options()));
    expect(entry.blocker).toBeNull();
    const docs = entry.certificates.filter((c) => c.current).map((c) => bodyOf(c.id));
    const outside = keyOfIndex(2);
    expect(docs.some((b) => b.claimed.some((m) => m.key === outside))).toBe(false);
    expect(docs.some((b) => (b.additionalKills ?? []).some((m) => m.key === outside && m.after === "KILLED"))).toBe(true);
  });

  it("fails closed when a previously credited kill is no longer killed at the head", async () => {
    await crewWithSurvivor([[1], [1, 5], [5]]);
    const run = await runGatekeeper(options());
    expect(classBlocker(run)).toContain("accepted kill(s) are not attributed to the test class together");
    expect(reissuedDirs()).toHaveLength(0);
    expect(certificateDirs()).toHaveLength(2);
  });

  it("fails closed when the head's PIT report lacks an entry for an original cluster member", async () => {
    await crewWithSurvivor(KILLS);
    // Mutation 3 is the unchanged survivor of the first item's original cluster.
    const run = await runGatekeeper(options({ runPhase: withoutMutation(need(h.options().runPhase, "runPhase"), 3, 1) }));
    expect(classBlocker(run)).not.toBeNull();
    expect(reissuedDirs()).toHaveLength(0);
    expect(certificateDirs()).toHaveLength(2);
  });
});

describe("the one correction round", () => {
  const FIX = "Remove this useless assignment";

  it("fixes an actionable finding: Writer with the finding, checks and audit repeated, new head, new SonarQube result", async () => {
    await crew({}, { gate: (i) => (i === 0 ? FAILING : PASSING), issues: (i) => (i === 0 ? [ownIssue(FIX)] : []) });
    expect(FIXED_CONTENT).not.toBe(CONTENT_B);
    const [, oldHead] = acceptedCommits() as [string, string];
    const before = { writer: h.calls.writer, auditor: h.calls.auditor };
    const run = await runGatekeeper(options());
    const entry = summaryOf(run);

    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(entry.correctionRounds).toBe(1);
    expect(entry.blocker).toBeNull();
    expect(entry.sonar.status).toBe("OK");
    // One Writer round that was told about the finding, one more Auditor call, repeated PIT attribution.
    expect(h.calls.writer).toBe(before.writer + 1);
    expect(h.calls.auditor).toBe(before.auditor + 1);
    expect(h.calls.prompts[before.writer]).toContain(FIX);
    expect(h.calls.prompts[before.writer]).toContain("java:S5778");
    expect(h.calls.phases["pit"]).toBe(4);
    // A new commit on the old head, pushed as a fast-forward of the same branch; the PR now stands on it.
    expect(entry.head).not.toBe(oldHead);
    expect(git(h.repo, ["rev-parse", `${entry.head}^`])).toBe(oldHead);
    expect(git(h.repo, ["diff", "--name-only", h.baseCommit, entry.head])).toBe(TEST_PATH);
    expect(remote.branchSha(entry.branch)).toBe(entry.head);
    expect(git(h.repo, ["rev-parse", `refs/heads/${entry.branch}`])).toBe(entry.head);
    expect(remote.pushes).toHaveLength(2);
    expect(github.created).toBe(1);
    expect(sonar.heads).toEqual([oldHead, entry.head]);
    // Certificates: every item's latest one states the new head and carries the external block; the chain is linked.
    const finals = entry.certificates.filter((c) => c.current);
    expect(finals).toHaveLength(2);
    expect(entry.certificates).toHaveLength(5);
    for (const c of finals) {
      const dir = need(certificateDirs().find((d) => certificate(`certificates/${d}`).certificate_id === c.id), "directory");
      const doc = certificate(`certificates/${dir}`);
      expect(doc.body.target.finalCandidateCommit).toBe(entry.head);
      expect(doc.external).toMatchObject({ state: "recorded", head: entry.head, status: "OK" });
      expect(doc.provisional).toBe(false);
      expect(entry.certificates.some((o) => o.id === c.supersedes && !o.current)).toBe(true);
    }
  });

  it("makes only one correction round: a gate that still fails afterwards holds the batch", async () => {
    await crew({}, { gate: () => FAILING, issues: () => [ownIssue(FIX)] });
    const writerBefore = h.calls.writer;
    const run = await runGatekeeper(options());
    const entry = summaryOf(run);
    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);
    expect(entry.correctionRounds).toBe(1);
    expect(h.calls.writer).toBe(writerBefore + 1);
    expect(entry.sonar.status).toBe("ERROR");
    expect(entry.blocker).toContain("still fails after the correction round");
    expect(github.created).toBe(1);
    for (const dir of certificateDirs()) expect(certificate(`certificates/${dir}`).external.state).toBe("unavailable");
    // Running again does not start another round.
    const again = await runGatekeeper(options());
    expect(again.campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);
    expect(h.calls.writer).toBe(writerBefore + 1);
  });
});
