import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkAccess } from "../../src/gatekeeper/access.js";
import { main } from "../../src/gatekeeper/cli.js";
import { gatekeeperConfig } from "../../src/gatekeeper/config.js";
import type { RunGitFn } from "../../src/gatekeeper/publisher.js";
import { GatekeeperError } from "../../src/gatekeeper/types.js";
import type { FixedInputs } from "../../src/pipeline/config.js";
import { parseTargetConfig } from "../../src/pit/target.js";
import { git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";
import { FakeGithub, FakeRemote } from "./fakes.js";

const TOKEN = `ghp_${"z".repeat(36)}`;

let root: string;
let repo: string;
let remote: FakeRemote;

function target(baseCommit: string) {
  return parseTargetConfig({
    repository: "https://github.com/example/validator",
    upstream: "https://github.com/apache/validator",
    baseCommit,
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
  });
}

beforeEach(() => {
  root = makeTempDir("access");
  repo = join(root, "clone");
  makeRepo(repo);
  remote = new FakeRemote(root, repo);
});
afterEach(() => removeDir(root));

function options(over: { gitRun?: RunGitFn; github?: FakeGithub } = {}) {
  const base = git(repo, ["rev-parse", "HEAD"]);
  const t = target(base);
  const fixed = { target: t } as unknown as FixedInputs;
  return { base, fixed, github: over.github ?? new FakeGithub(remote, gatekeeperConfig(t)), opts: { workRoot: root, targetRepo: repo, env: { GITHUB_TOKEN: TOKEN }, fixed, remoteOverride: remote.bare, gitRun: over.gitRun ?? remote.run } };
}

describe("checkAccess", () => {
  it("dry-run pushes the base commit to the access-check ref and writes no ref", async () => {
    const { base, github, opts } = options();
    await checkAccess({ ...opts, github });
    expect(remote.pushes).toHaveLength(1);
    expect(remote.pushes[0]?.args).toContain("--dry-run");
    expect(remote.pushes[0]?.args.at(-1)).toBe(`${base}:refs/heads/graveyard/access-check`);
    expect(remote.branchSha("graveyard/access-check")).toBeUndefined();
  });

  it("checks the fork rules first: an unsafe repository stops before any push", async () => {
    const { github, opts } = options();
    github.info = { ...github.info, fork: false };
    await expect(checkAccess({ ...opts, github })).rejects.toThrow(GatekeeperError);
    expect(remote.pushes).toHaveLength(0);
  });

  it("fails with Git's redacted error when the push is refused", async () => {
    const refuse: RunGitFn = () => Promise.resolve({ code: 128, stdout: "", stderr: `remote: Write access to repository not granted. token ${TOKEN}` });
    const { github, opts } = options({ gitRun: refuse });
    const failure = checkAccess({ ...opts, github });
    await expect(failure).rejects.toThrow(/Write access to repository not granted/);
    await expect(failure).rejects.not.toThrow(new RegExp(TOKEN));
  });

  it("needs the token", async () => {
    const { github, opts } = options();
    await expect(checkAccess({ ...opts, env: {} })).rejects.toThrow(/GITHUB_TOKEN/);
    expect(github).toBeDefined();
  });
});

describe("gatekeeper --check-access", () => {
  it("needs --target", async () => {
    let err = "";
    const code = await main(["--check-access"], { out: () => undefined, err: (t) => (err += t) }, { GRAVEYARD_WORK_ROOT: root });
    expect(code).toBe(2);
    expect(err).toContain("--target");
  });

  it("is a known flag that needs no --state", async () => {
    let err = "";
    // Without a token the check fails with exit 1 and a message, never with a usage error.
    const code = await main(["--check-access", "--target", "clone"], { out: () => undefined, err: (t) => (err += t) }, { GRAVEYARD_WORK_ROOT: root });
    expect(code).toBe(1);
    expect(err).not.toContain("needs --state");
  });
});
