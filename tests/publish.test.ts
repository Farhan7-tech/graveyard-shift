import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitRepo, itemRefName, reconcileRef } from "../src/workflow/git-ref.js";
import { addCommit, git, makeRepo, makeTempDir, removeDir } from "./helpers/fixture.js";

vi.setConfig({ testTimeout: 60_000 });

describe("reconcileRef (publish reconciliation)", () => {
  let dir: string;
  let repoPath: string;
  let commit: string;
  let repo: GitRepo;
  const ref = itemRefName("camp", "wi_0123456789abcdef");

  beforeEach(() => {
    dir = makeTempDir("publish");
    repoPath = join(dir, "repo");
    commit = makeRepo(repoPath);
    repo = new GitRepo(repoPath, join(dir, "no-hooks"));
  });
  afterEach(() => {
    removeDir(dir);
  });

  it("names the ref refs/graveyard/<campaign>/<item id>", () => {
    expect(ref).toBe("refs/graveyard/camp/wi_0123456789abcdef");
  });

  it("creates an absent ref", async () => {
    const outcome = await reconcileRef(repo, ref, commit);
    expect(outcome).toEqual({ action: "created", commit });
    expect(git(repoPath, ["rev-parse", ref])).toBe(commit);
  });

  it("accepts an abbreviated commit and stores the full id", async () => {
    const outcome = await reconcileRef(repo, ref, commit.slice(0, 10));
    expect(outcome).toEqual({ action: "created", commit });
  });

  it("reuses a present ref with the expected commit and changes nothing", async () => {
    git(repoPath, ["update-ref", ref, commit]);
    const outcome = await reconcileRef(repo, ref, commit);
    expect(outcome).toEqual({ action: "reused", commit });
    expect(await repo.listRefs("refs/graveyard/")).toEqual([{ ref, commit }]);
  });

  it("reports a conflict for a present ref with another commit and leaves it untouched", async () => {
    const other = addCommit(repoPath, "other.txt");
    git(repoPath, ["update-ref", ref, other]);
    const outcome = await reconcileRef(repo, ref, commit);
    expect(outcome).toEqual({ action: "conflict", commit, existing: other });
    expect(git(repoPath, ["rev-parse", ref])).toBe(other);
  });

  it("is idempotent: a second call reuses what the first created", async () => {
    expect((await reconcileRef(repo, ref, commit)).action).toBe("created");
    expect((await reconcileRef(repo, ref, commit)).action).toBe("reused");
    expect(await repo.listRefs("refs/graveyard/")).toHaveLength(1);
  });

  it("fails for a commit that does not exist and creates nothing", async () => {
    await expect(reconcileRef(repo, ref, "deadbeefdeadbeef")).rejects.toThrow(/does not exist/);
    expect(await repo.readRef(ref)).toBeUndefined();
  });

  it("creates the ref with the zero old value, so a lost race cannot overwrite", async () => {
    git(repoPath, ["update-ref", ref, commit]);
    expect(await repo.createRef(ref, commit)).toBe(false);
  });

  it("does not run Git hooks", async () => {
    const { writeFileSync, mkdirSync, existsSync } = await import("node:fs");
    const marker = join(dir, "hook-ran");
    mkdirSync(join(repoPath, ".git", "hooks"), { recursive: true });
    const script = `#!/bin/sh\necho ran > "${marker.replaceAll("\\", "/")}"\nexit 0\n`;
    writeFileSync(join(repoPath, ".git", "hooks", "reference-transaction"), script, { mode: 0o755 });
    await reconcileRef(repo, ref, commit);
    expect(existsSync(marker)).toBe(false);
  });

  it("returns nothing for refs that do not exist", async () => {
    expect(await repo.readRef("refs/graveyard/none")).toBeUndefined();
    expect(await repo.listRefs("refs/graveyard/")).toEqual([]);
  });
});
