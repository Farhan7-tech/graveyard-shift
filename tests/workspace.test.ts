import { mkdirSync, symlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInWorkspace, workRoot, WORK_ROOT_VARIABLE, WorkspacePathError } from "../src/fs/workspace.js";
import { makeTempDir, removeDir } from "./helpers/fixture.js";

describe("workRoot", () => {
  it("uses GRAVEYARD_WORK_ROOT when set", () => {
    expect(workRoot({ [WORK_ROOT_VARIABLE]: "elsewhere" }, resolve("base"))).toBe(resolve("base", "elsewhere"));
    expect(workRoot({ [WORK_ROOT_VARIABLE]: resolve("abs") }, resolve("base"))).toBe(resolve("abs"));
  });

  it("defaults to .work under the current directory", () => {
    expect(workRoot({}, resolve("base"))).toBe(resolve("base", ".work"));
    expect(workRoot({ [WORK_ROOT_VARIABLE]: "" }, resolve("base"))).toBe(resolve("base", ".work"));
  });
});

describe("resolveInWorkspace", () => {
  let root: string;
  beforeEach(() => {
    root = makeTempDir("ws");
  });
  afterEach(() => {
    removeDir(root);
  });

  it("resolves plain names and nested names inside the root", () => {
    expect(resolveInWorkspace(root, "state")).toBe(join(root, "state"));
    expect(resolveInWorkspace(root, "a/b.c/d_e-f")).toBe(join(root, "a", "b.c", "d_e-f"));
    expect(resolveInWorkspace(root, "items.json").startsWith(root + sep)).toBe(true);
  });

  it.each([
    ["traversal", "../outside"],
    ["nested traversal", "a/../../outside"],
    ["current directory", "."],
    ["parent directory", ".."],
    ["hidden name", ".hidden"],
    ["absolute posix path", "/etc/passwd"],
    ["drive letter", "C:/Windows"],
    ["drive letter with backslash", String.raw`C:\Windows`],
    ["drive-relative name", "C:state"],
    ["UNC path", String.raw`\\server\share\x`],
    ["UNC path with slashes", "//server/share/x"],
    ["leading dash", "-rf"],
    ["leading dash in a later segment", "a/-b"],
    ["backslash separator", String.raw`a\b`],
    ["empty name", ""],
    ["empty segment", "a//b"],
    ["trailing slash", "a/"],
    ["space", "a b"],
    ["null byte", "a\u0000b"],
    ["alternate data stream", "a:stream"],
  ])("refuses %s", (_label, name) => {
    expect(() => resolveInWorkspace(root, name)).toThrow(WorkspacePathError);
  });

  it("refuses an existing link that resolves outside the real root", (context) => {
    const outside = makeTempDir("ws-outside");
    try {
      try {
        symlinkSync(outside, join(root, "escape"), "junction");
      } catch {
        context.skip();
        return;
      }
      expect(() => resolveInWorkspace(root, "escape")).toThrow(/link/);
      expect(() => resolveInWorkspace(root, "escape/inner")).toThrow(/link/);
    } finally {
      removeDir(outside);
    }
  });

  it("accepts a link that stays inside the root", (context) => {
    mkdirSync(join(root, "real"));
    try {
      symlinkSync(join(root, "real"), join(root, "alias"), "junction");
    } catch {
      context.skip();
      return;
    }
    expect(resolveInWorkspace(root, "alias/file.txt")).toBe(join(root, "alias", "file.txt"));
  });

  it("accepts names under a root that does not exist yet", () => {
    const missing = join(root, "not-created");
    expect(resolveInWorkspace(missing, "state")).toBe(join(missing, "state"));
  });
});
