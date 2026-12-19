import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatekeeperConfig } from "../../src/gatekeeper/config.js";
import { ASKPASS_TOKEN_VARIABLE, createGitPublisher, writeAskpassHelper, type RunGitFn } from "../../src/gatekeeper/publisher.js";
import { GatekeeperError } from "../../src/gatekeeper/types.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { runGit } from "../../src/pipeline/git.js";
import { gitExecutable } from "../../src/tools/executables.js";
import { addCommit, git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";
import { FakeRemote, localTransportWorks } from "./fakes.js";

const TOKEN = `ghp_${"z".repeat(36)}`;
const BRANCH = "graveyard/camp/ISBNValidator-abcdef12";

let root: string;
let repo: string;
let hooks: string;
let remote: FakeRemote;

const config = () =>
  gatekeeperConfig(
    parseTargetConfig({
      repository: "https://github.com/example/validator",
      upstream: "https://github.com/apache/validator",
      baseCommit: "a".repeat(40),
      pitVersion: "1.31.0",
      pitJunit5PluginVersion: "1.2.3",
      commonsTextVersion: "1.14.0",
      commonsLang3Version: "3.18.0",
      threads: 1,
      fullMutationMatrix: true,
      mutators: "DEFAULTS",
      targetTests: "a.*",
      targetClasses: ["a.B"],
      gatekeeper: { defaultBranch: "master", sonarProject: "p", sonarOrganization: "o" },
    }),
  );

function publisher(extra: { remoteOverride?: string; run?: RunGitFn } = {}) {
  return createGitPublisher({ repo, hooksDir: hooks, askpassDir: join(root, "askpass"), config: config(), token: TOKEN, run: remote.run, remoteOverride: remote.bare, ...extra });
}

beforeEach(() => {
  root = makeTempDir("publisher");
  repo = join(root, "clone");
  hooks = join(root, "hooks");
  makeRepo(repo);
  remote = new FakeRemote(root, repo);
});
afterEach(() => removeDir(root));

describe("the askpass helper", () => {
  it("holds no secret: it reads the token from the environment of the Git child", () => {
    const path = writeAskpassHelper(join(root, "helper"));
    const text = readFileSync(path, "utf8");
    expect(text).toContain(ASKPASS_TOKEN_VARIABLE);
    expect(text).not.toContain(TOKEN);
    expect(text).toMatch(/x-access-token/);
  });

  it("is a cmd file on Windows and a shell script elsewhere", () => {
    expect(writeAskpassHelper(join(root, "w"), "win32")).toMatch(/askpass\.cmd$/);
    expect(writeAskpassHelper(join(root, "p"), "linux")).toMatch(/askpass\.sh$/);
  });
});

describe("push", () => {
  it("creates the branch with the token only in the askpass variable of Git's environment", async () => {
    const head = git(repo, ["rev-parse", "HEAD"]);
    await publisher().push(BRANCH, head);
    expect(remote.branchSha(BRANCH)).toBe(head);
    const push = remote.pushes[0];
    expect(push).toBeDefined();
    // Never in an argument, and not in the remote URL.
    for (const call of remote.calls) expect(call.args.join(" ")).not.toContain(TOKEN);
    expect(push?.args).toContain("credential.helper=");
    expect(push?.args).toContain("--no-verify");
    expect(push?.args.some((a) => a.startsWith("+") || a === "--force" || a === "-f" || a.startsWith("--force"))).toBe(false);
    // In the environment of the Git child only as the askpass variable, with the helper named by GIT_ASKPASS.
    const env = push?.env ?? {};
    expect(Object.entries(env).filter(([, v]) => v === TOKEN).map(([k]) => k)).toEqual([ASKPASS_TOKEN_VARIABLE]);
    expect(existsSync(env["GIT_ASKPASS"] ?? "")).toBe(true);
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    // Not in the process's own environment, in the clone's config or in the helper.
    expect(Object.values(process.env)).not.toContain(TOKEN);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain(TOKEN);
    expect(readFileSync(env["GIT_ASKPASS"] ?? "", "utf8")).not.toContain(TOKEN);
  });

  it("fast-forwards a branch but never forces: a diverged push is refused and the branch stays", async () => {
    const first = git(repo, ["rev-parse", "HEAD"]);
    await publisher().push(BRANCH, first);
    const second = addCommit(repo, "second.txt");
    await publisher().push(BRANCH, second);
    expect(remote.branchSha(BRANCH)).toBe(second);
    // A commit that does not descend from the remote head.
    git(repo, ["checkout", "--quiet", "-b", "other", first]);
    const diverged = addCommit(repo, "diverged.txt");
    await expect(publisher().push(BRANCH, diverged)).rejects.toThrow(GatekeeperError);
    expect(remote.branchSha(BRANCH)).toBe(second);
  });

  it("tells ancestors from other commits", async () => {
    const first = git(repo, ["rev-parse", "HEAD"]);
    const second = addCommit(repo, "second.txt");
    const p = publisher();
    expect(await p.isAncestor(first, second)).toBe(true);
    expect(await p.isAncestor(second, first)).toBe(false);
    expect(await p.isAncestor("f".repeat(40), second)).toBe(false);
  });

  it.each([
    ["a branch outside graveyard/", "main"],
    ["a branch with traversal", "graveyard/../x"],
  ])("refuses %s", async (_label, branch) => {
    await expect(publisher().push(branch, git(repo, ["rev-parse", "HEAD"]))).rejects.toThrow(GatekeeperError);
    expect(remote.pushes).toHaveLength(0);
  });

  it("refuses something that is not a full SHA", async () => {
    await expect(publisher().push(BRANCH, "HEAD")).rejects.toThrow(GatekeeperError);
  });

  it("refuses a remote that names credentials or the upstream", () => {
    expect(() => publisher({ remoteOverride: `https://${TOKEN}@github.com/example/validator.git` })).toThrow(GatekeeperError);
    expect(() => publisher({ remoteOverride: "https://github.com/apache/validator.git" })).toThrow(GatekeeperError);
  });
}, 30000);

describe("access check", () => {
  it("runs a dry-run push to refs/heads/graveyard/access-check through the askpass variable and writes no ref", async () => {
    const head = git(repo, ["rev-parse", "HEAD"]);
    await publisher().checkAccess(head);
    const push = remote.pushes[0];
    expect(push?.args).toContain("--dry-run");
    expect(push?.args.at(-1)).toBe(`${head}:refs/heads/graveyard/access-check`);
    for (const call of remote.calls) expect(call.args.join(" ")).not.toContain(TOKEN);
    expect(Object.entries(push?.env ?? {}).filter(([, v]) => v === TOKEN).map(([k]) => k)).toEqual([ASKPASS_TOKEN_VARIABLE]);
    expect(remote.branchSha("graveyard/access-check")).toBeUndefined();
  });

  it("fails with Git's error, redacted, when the remote refuses", async () => {
    const refuse: RunGitFn = () => Promise.resolve({ code: 128, stdout: "", stderr: `remote: Permission denied to ${TOKEN}\nfatal: unable to access` });
    const failure = publisher({ run: refuse }).checkAccess(git(repo, ["rev-parse", "HEAD"]));
    await expect(failure).rejects.toThrow(GatekeeperError);
    await expect(failure).rejects.toThrow(/Permission denied/);
    await expect(failure).rejects.not.toThrow(new RegExp(TOKEN));
  });

  it("refuses something that is not a full SHA", async () => {
    await expect(publisher().checkAccess("HEAD")).rejects.toThrow(GatekeeperError);
    expect(remote.pushes).toHaveLength(0);
  });

  it("with the real git, succeeds and leaves the remote without any ref (skipped where Git's local transport is forbidden)", async (ctx) => {
    const real = join(root, "real-access.git");
    execFileSync(gitExecutable(), ["init", "--bare", "--quiet", real], { windowsHide: true });
    if (!localTransportWorks(repo, real)) ctx.skip();
    const p = createGitPublisher({ repo, hooksDir: hooks, askpassDir: join(root, "askpass3"), config: config(), token: TOKEN, run: runGit, remoteOverride: real });
    await p.checkAccess(git(repo, ["rev-parse", "HEAD"]));
    expect(execFileSync(gitExecutable(), ["-C", real, "for-each-ref"], { encoding: "utf8", windowsHide: true })).toBe("");
    // A remote that does not exist is an error, not a pass.
    const missing = createGitPublisher({ repo, hooksDir: hooks, askpassDir: join(root, "askpass4"), config: config(), token: TOKEN, run: runGit, remoteOverride: join(root, "nope.git") });
    await expect(missing.checkAccess(git(repo, ["rev-parse", "HEAD"]))).rejects.toThrow(GatekeeperError);
  });
}, 30000);

describe("push through Git's own transport", () => {
  it("creates a branch and refuses a non-fast-forward, with the real git (skipped where Git's local transport is forbidden)", async (ctx) => {
    execFileSync(gitExecutable(), ["init", "--bare", "--quiet", join(root, "real.git")], { windowsHide: true });
    const real = join(root, "real.git");
    if (!localTransportWorks(repo, real)) ctx.skip();
    const first = git(repo, ["rev-parse", "HEAD"]);
    const p = createGitPublisher({ repo, hooksDir: hooks, askpassDir: join(root, "askpass2"), config: config(), token: TOKEN, run: runGit, remoteOverride: real });
    await p.push(BRANCH, first);
    expect(git(real, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(first);
    const second = addCommit(repo, "second.txt");
    await p.push(BRANCH, second);
    git(repo, ["checkout", "--quiet", "-b", "other", first]);
    await expect(p.push(BRANCH, addCommit(repo, "diverged.txt"))).rejects.toThrow(GatekeeperError);
    expect(git(real, ["rev-parse", `refs/heads/${BRANCH}`])).toBe(second);
  });
}, 30000);
