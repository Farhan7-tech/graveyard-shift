import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCertificate, type CertificateFile } from "../../src/certificate/certificate.js";
import { gatekeeperConfig, type GatekeeperConfig } from "../../src/gatekeeper/config.js";
import { branchName } from "../../src/gatekeeper/plan.js";
import { copyFinishedState, POST_RUN_COPY_FILE } from "../../src/gatekeeper/postrun-copy.js";
import { runGatekeeper, type GatekeeperOptions, type GatekeeperRun } from "../../src/gatekeeper/run.js";
import { classFileStem, readClassStates } from "../../src/gatekeeper/summary.js";
import { GatekeeperError } from "../../src/gatekeeper/types.js";
import type { FixedInputs } from "../../src/pipeline/config.js";
import { readRunLog } from "../../src/workflow/coordinator.js";
import { git, makeTempDir, removeDir } from "../helpers/fixture.js";
import { BASELINE_TESTS, CLASS_NAME, CONTENT_A, CONTENT_B, makeHarness, type Harness } from "../pipeline/harness.js";
import { FakeGithub, FakeRemote, FakeSonar, PASSING, fakeClock } from "./fakes.js";

// Every run makes real git worktrees and plumbing commits.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const TOKEN = `github_pat_${"q".repeat(40)}`;
const TEST_PATH = "src/test/java/org/apache/commons/validator/routines/ISBNValidatorGraveyardTest.java";
const COPY = "state-revalidated";

let root: string;
let h: Harness;
let remote: FakeRemote;
let github: FakeGithub;
let sonar: FakeSonar;
let clock: ReturnType<typeof fakeClock>;
let config: GatekeeperConfig;

beforeEach(() => {
  root = makeTempDir("revalidate");
  clock = fakeClock();
});
afterEach(() => removeDir(root));

function need<T>(value: T | null | undefined, what: string): T {
  if (value === undefined || value === null) throw new Error(`the harness has no ${what}`);
  return value;
}

function fixedOf(): FixedInputs {
  const fixed = need(h.options().fixed, "fixed inputs");
  return {
    ...fixed,
    target: {
      ...fixed.target,
      repository: "https://github.com/example/validator",
      upstream: "https://github.com/apache/validator",
      gatekeeper: { defaultBranch: "master", sonarProject: "example_validator", sonarOrganization: "example" },
    },
  };
}

/** The crew accepts two tests of one class (two commits, one on top of the other). */
async function crew(): Promise<void> {
  h = makeHarness(root, { kills: [[5, 1], [5, 1, 3]], contents: [CONTENT_A, CONTENT_B, CONTENT_B] });
  await h.run({ limit: 2 });
  config = gatekeeperConfig(fixedOf().target);
  remote = new FakeRemote(root, h.repo);
  github = new FakeGithub(remote, config);
  sonar = new FakeSonar(github, { gate: () => PASSING, issues: () => [] });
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
    leaseTtlMs: 500,
    ...extra,
  };
}

const copyDir = (): string => join(root, COPY);

function revalidateOptions(extra: Partial<GatekeeperOptions> = {}): GatekeeperOptions {
  return options({ stateDir: copyDir(), revalidateClasses: [CLASS_NAME], ...extra });
}

/** Path and SHA-256 of every file under `dir`, in a stable order. */
function treeHash(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string, rel: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path, `${rel}${name}/`);
      else lines.push(`${rel}${name} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
    }
  };
  walk(dir, "");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function stateOf(stateDir: string) {
  return need(readClassStates(stateDir).find((s) => s.className === CLASS_NAME), "class state");
}

function certificate(stateDir: string, dir: string): CertificateFile {
  const parsed = parseCertificate(JSON.parse(readFileSync(join(stateDir, dir, "certificate.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function events(stateDir: string, event: string): Record<string, unknown>[] {
  return readRunLog(stateDir).records.filter((r) => r.event === event);
}

/** The recheck cannot finish at reissue: the old certificates are not where the Gatekeeper expects them. */
async function blockAtReissue(): Promise<GatekeeperRun> {
  renameSync(join(h.stateDir, "certificates"), join(h.stateDir, "certificates.away"));
  const run = await runGatekeeper(options());
  renameSync(join(h.stateDir, "certificates.away"), join(h.stateDir, "certificates"));
  return run;
}

function noWrites(): void {
  expect(remote.pushes).toHaveLength(0);
  expect(github.created).toBe(0);
  expect(github.updated).toBe(0);
  expect(github.prs).toHaveLength(0);
  expect(sonar.heads).toHaveLength(0);
}

describe("postrun-copy", () => {
  it("copies a finished state, skips only top-level verify-* directories, marks the copy, and leaves the source byte-identical", async () => {
    await crew();
    await runGatekeeper(options());
    const nested = join(h.stateDir, "items", "wi_x", "artifacts", "verify-r1-pit");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "mutations.xml"), "<mutations/>");
    const skipped = join(h.stateDir, "verify-abc");
    mkdirSync(join(skipped, "inner"), { recursive: true });
    writeFileSync(join(skipped, "inner", "big.bin"), "x");

    const before = treeHash(h.stateDir);
    const { marker } = copyFinishedState({ workRoot: root, from: "state", to: COPY, now: clock.now });
    expect(treeHash(h.stateDir)).toBe(before);

    expect(existsSync(join(copyDir(), "verify-abc"))).toBe(false);
    expect(readdirSync(copyDir()).some((n) => n.startsWith("verify-"))).toBe(false);
    expect(readFileSync(join(copyDir(), "items", "wi_x", "artifacts", "verify-r1-pit", "mutations.xml"), "utf8")).toBe("<mutations/>");
    expect(marker.skippedTopLevelDirectories).toEqual(["verify-abc"]);
    const written = JSON.parse(readFileSync(join(copyDir(), POST_RUN_COPY_FILE), "utf8")) as Record<string, unknown>;
    expect(written).toEqual({ ...marker });
    expect(Object.keys(written).sort()).toEqual(["copiedAt", "files", "skippedTopLevelDirectories", "sourceRunLogSha256", "sourceState", "sourceSummarySha256"]);
    expect(written["sourceState"]).toBe("state");
    expect(written["copiedAt"]).toBe(clock.now().toISOString());
    expect(written["sourceRunLogSha256"]).toBe(createHash("sha256").update(readFileSync(join(h.stateDir, "run.jsonl"))).digest("hex"));
    expect(written["sourceSummarySha256"]).toBe(createHash("sha256").update(readFileSync(join(h.stateDir, "gatekeeper", "summary.json"))).digest("hex"));
    expect(written["files"]).toBeGreaterThan(0);
    expect(existsSync(join(copyDir(), "ledger.sqlite"))).toBe(true);
    expect(existsSync(join(copyDir(), "gatekeeper", "classes", `${classFileStem(CLASS_NAME)}.json`))).toBe(true);

    // Never over an existing target, never from a missing source.
    expect(() => copyFinishedState({ workRoot: root, from: "state", to: COPY })).toThrow(/already exists/);
    expect(() => copyFinishedState({ workRoot: root, from: "nope", to: "other" })).toThrow(GatekeeperError);
    expect(treeHash(h.stateDir)).toBe(before);
  });

  it("lists skipped directories in code-unit order and writes a byte-identical copy and marker on every run", async () => {
    await crew();
    await runGatekeeper(options());
    for (const name of ["verify-a2", "verify-a", "verify-B", "verify-a10"]) mkdirSync(join(h.stateDir, name), { recursive: true });

    const first = copyFinishedState({ workRoot: root, from: "state", to: COPY, now: clock.now });
    const second = copyFinishedState({ workRoot: root, from: "state", to: `${COPY}-again`, now: clock.now });

    // "B" (0x42) sorts before "a" (0x61), and "a10" before "a2": code-unit order, not locale order.
    expect(first.marker.skippedTopLevelDirectories).toEqual(["verify-B", "verify-a", "verify-a10", "verify-a2"]);
    expect(second.marker).toEqual(first.marker);
    expect(treeHash(join(root, `${COPY}-again`))).toBe(treeHash(copyDir()));
    expect(readFileSync(join(root, `${COPY}-again`, POST_RUN_COPY_FILE))).toEqual(readFileSync(join(copyDir(), POST_RUN_COPY_FILE)));
  });
});

describe("--revalidate-class refusals", () => {
  it("is refused on a state without POST-RUN-COPY.json, before anything happens", async () => {
    await crew();
    const before = treeHash(h.stateDir);
    await expect(runGatekeeper(options({ revalidateClasses: [CLASS_NAME] }))).rejects.toThrow(/POST-RUN-COPY\.json/);
    expect(treeHash(h.stateDir)).toBe(before);
    noWrites();
  });

  it("is refused together with --dry-run, --retry-class or --class", async () => {
    await crew();
    copyFinishedState({ workRoot: root, from: "state", to: COPY });
    await expect(runGatekeeper(revalidateOptions({ dryRun: true }))).rejects.toThrow(/--dry-run/);
    await expect(runGatekeeper(revalidateOptions({ retryClass: "ISBNValidator" }))).rejects.toThrow(/--retry-class/);
    await expect(runGatekeeper(revalidateOptions({ classes: ["ISBNValidator"] }))).rejects.toThrow(/--class/);
    noWrites();
  });

  it("is refused for a class whose blocker was not raised at recheck or reissue (a publication blocker)", async () => {
    await crew();
    const branch = branchName("camp1", h.baseCommit, CLASS_NAME);
    git(h.repo, ["checkout", "--quiet", "--detach", h.baseCommit]);
    git(h.repo, ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "foreign"]);
    git(remote.bare, ["update-ref", `refs/heads/${branch}`, git(h.repo, ["rev-parse", "HEAD"])]);
    const first = await runGatekeeper(options());
    expect(first.summary?.classes[0]?.blocker).toContain("not an ancestor");

    copyFinishedState({ workRoot: root, from: "state", to: COPY });
    const classBefore = stateOf(copyDir());
    await expect(runGatekeeper(revalidateOptions())).rejects.toThrow(/not raised at recheck or reissue/);
    // The refusal happens inside the campaign (the run log notes its start), but the class is untouched.
    expect(stateOf(copyDir())).toEqual(classBefore);
    expect(events(copyDir(), "gatekeeper.revalidate")).toHaveLength(0);
    expect(events(copyDir(), "item.superseded")).toHaveLength(0);
    expect(remote.pushes).toHaveLength(0);
    expect(github.created).toBe(0);
  });

  it("is refused for a class without a blocker", async () => {
    await crew();
    await runGatekeeper(options());
    copyFinishedState({ workRoot: root, from: "state", to: COPY });
    await expect(runGatekeeper(revalidateOptions())).rejects.toThrow(/no recorded blocker/);
  });
});

describe("--revalidate-class", () => {
  it("revalidates a class blocked at reissue: certificates reissued and provisional, nothing published, no model call", async () => {
    await crew();
    const blocked = await blockAtReissue();
    const blocker = need(blocked.summary?.classes[0]?.blocker, "blocker");
    expect(blocker).toContain("does not exist");
    expect(blocked.summary?.classes[0]?.certificates).toEqual([]);
    expect(readdirSync(join(h.stateDir, "certificates"))).toHaveLength(2);

    copyFinishedState({ workRoot: root, from: "state", to: COPY });
    const originalBefore = treeHash(h.stateDir);
    const modelCalls = { writer: h.calls.writer, auditor: h.calls.auditor };
    const pitBefore = h.calls.phases["pit"] ?? 0;
    const lines: string[] = [];

    const run = await runGatekeeper(revalidateOptions({ out: (l) => lines.push(l) }));
    expect(run.campaign?.outcomes.map((o) => o.outcome)).toEqual(["completed"]);

    // The class state records the revalidation; the certificates are reissued at the head and still provisional.
    const state = stateOf(copyDir());
    expect(state.blocker).toBeNull();
    expect(state.revalidated).toEqual({ at: clock.now().toISOString(), publication: "not performed" });
    expect(state.pr).toBeNull();
    expect(state.sonar.status).toBe("PENDING");
    expect(state.correctionRounds).toBe(0);
    const finals = state.certificates.filter((c) => c.final);
    expect(finals).toHaveLength(2);
    expect(state.certificates).toHaveLength(3);
    for (const c of finals) {
      const doc = certificate(copyDir(), c.dir);
      expect(doc.body.target.finalCandidateCommit).toBe(state.head);
      expect(doc.external.state).toBe("unavailable");
      expect(doc.provisional).toBe(true);
    }
    expect(run.summary?.classes[0]?.blocker).toBeNull();

    // Nothing was published and no model was called. The item's own verify-r* phase directories are copied (only top-level
    // verify-* directories are not), so intact phase results are reused instead of the verification running again.
    noWrites();
    expect({ writer: h.calls.writer, auditor: h.calls.auditor }).toEqual(modelCalls);
    expect(h.calls.phases["pit"]).toBe(pitBefore);
    expect(remote.branchSha(state.branch)).toBeUndefined();

    // The log says what happened, reuse included.
    const revalidate = events(copyDir(), "gatekeeper.revalidate");
    expect(revalidate).toHaveLength(1);
    expect(revalidate[0]).toMatchObject({ class: CLASS_NAME, head: state.head });
    expect(String(revalidate[0]?.["previousBlocker"])).toBe(blocker);
    const phases = events(copyDir(), "gatekeeper.revalidate_phases");
    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({ reused: 3, rerun: 0 });
    expect(events(copyDir(), "gatekeeper.revalidate_phases_on_record")).toHaveLength(1);
    expect(events(copyDir(), "gatekeeper.revalidated")).toHaveLength(1);
    expect(events(copyDir(), "gatekeeper.step").map((r) => r["step"])).not.toContain("publish");

    // The fork-only plan is printed like --dry-run does, without a write.
    expect(run.publicationPlan).toEqual([
      {
        class: "ISBNValidator",
        className: CLASS_NAME,
        repository: "example/validator",
        branch: state.branch,
        head: state.head,
        testPath: TEST_PATH,
        filesChanged: [TEST_PATH],
        items: 2,
        problem: null,
        remoteBranch: null,
        pullRequest: null,
      },
    ]);
    const printed = JSON.parse(lines.join("\n")) as { dryRun: boolean; repository: string; classes: unknown[] };
    expect(printed).toMatchObject({ dryRun: true, repository: "example/validator" });
    expect(printed.classes).toHaveLength(1);

    // The campaign's own state was never touched.
    expect(treeHash(h.stateDir)).toBe(originalBefore);
    expect(stateOf(h.stateDir).blocker).toBe(blocker);
  });

  it("makes no GitHub write even when the clients would allow one, and leaves a finished revalidation alone when run again", async () => {
    await crew();
    await blockAtReissue();
    copyFinishedState({ workRoot: root, from: "state", to: COPY });
    await runGatekeeper(revalidateOptions());
    noWrites();

    // The class is not blocked any more: it cannot be revalidated a second time.
    await expect(runGatekeeper(revalidateOptions())).rejects.toThrow(/no recorded blocker/);
    // A normal run of the copy does nothing for the finished item.
    const again = await runGatekeeper(options({ stateDir: copyDir() }));
    expect(again.campaign?.outcomes.map((o) => o.outcome)).toEqual(["skipped"]);
    noWrites();
  });
});
