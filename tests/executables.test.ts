import { isAbsolute, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { gitExecutable, GIT_VARIABLE } from "../src/tools/executables.js";

describe("gitExecutable", () => {
  it("uses GRAVEYARD_GIT when it is absolute and exists", () => {
    const path = resolve("fake-git");
    expect(gitExecutable({ env: { [GIT_VARIABLE]: path }, exists: (p) => p === path })).toBe(path);
  });

  it("refuses a relative or missing GRAVEYARD_GIT instead of falling back", () => {
    expect(() => gitExecutable({ env: { [GIT_VARIABLE]: "git" }, exists: () => true })).toThrow(/absolute/);
    expect(() => gitExecutable({ env: { [GIT_VARIABLE]: resolve("nope") }, exists: () => false })).toThrow(/does not exist/);
  });

  it("takes the first existing Windows location", () => {
    const found = gitExecutable({ env: {}, platform: "win32", exists: (p) => p.includes("Program Files (x86)") });
    expect(found).toBe(String.raw`C:\Program Files (x86)\Git\cmd\git.exe`);
    expect(gitExecutable({ env: {}, platform: "win32", exists: () => true })).toBe(
      String.raw`C:\Program Files\Git\cmd\git.exe`,
    );
  });

  it("takes the first existing Linux or macOS location", () => {
    expect(gitExecutable({ env: {}, platform: "linux", exists: (p) => p === "/usr/local/bin/git" })).toBe("/usr/local/bin/git");
    expect(gitExecutable({ env: {}, platform: "darwin", exists: (p) => p === "/opt/homebrew/bin/git" })).toBe(
      "/opt/homebrew/bin/git",
    );
    expect(gitExecutable({ env: {}, platform: "linux", exists: () => true })).toBe("/usr/bin/git");
  });

  it("explains how to fix it when no location holds Git", () => {
    expect(() => gitExecutable({ env: {}, platform: "linux", exists: () => false })).toThrow(/GRAVEYARD_GIT/);
  });

  it("finds an absolute Git on this machine", () => {
    expect(isAbsolute(gitExecutable())).toBe(true);
  });
});
