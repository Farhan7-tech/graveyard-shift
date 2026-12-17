import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileAtomic, writeJsonAtomic } from "../src/fs/atomic.js";
import { makeTempDir, removeDir } from "./helpers/fixture.js";

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("atomic");
  });
  afterEach(() => {
    removeDir(dir);
  });

  it("creates the file and its parent directories", () => {
    const target = join(dir, "a", "b", "file.txt");
    writeFileAtomic(target, "hello");
    expect(readFileSync(target, "utf8")).toBe("hello");
  });

  it("replaces an existing file completely", () => {
    const target = join(dir, "file.txt");
    writeFileSync(target, "old content that is longer");
    writeFileAtomic(target, "new");
    expect(readFileSync(target, "utf8")).toBe("new");
  });

  it("leaves no temp file behind", () => {
    const target = join(dir, "file.txt");
    writeFileAtomic(target, "data");
    expect(readdirSync(dir)).toEqual(["file.txt"]);
  });

  it("writes bytes", () => {
    const target = join(dir, "bytes.bin");
    writeFileAtomic(target, new Uint8Array([1, 2, 3, 255]));
    expect([...readFileSync(target)]).toEqual([1, 2, 3, 255]);
  });

  it("keeps the old file and removes the temp file when the rename fails", () => {
    const target = join(dir, "occupied");
    mkdirSync(target); // a directory cannot be replaced by a file
    expect(() => writeFileAtomic(target, "x")).toThrow();
    expect(readdirSync(dir)).toEqual(["occupied"]);
  });

  it("writes JSON with a trailing newline", () => {
    const target = join(dir, "data.json");
    writeJsonAtomic(target, { a: 1 });
    expect(readFileSync(target, "utf8")).toBe('{\n  "a": 1\n}\n');
  });
});
