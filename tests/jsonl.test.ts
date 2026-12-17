import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlLog, readJsonl } from "../src/log/jsonl.js";
import { makeTempDir, removeDir } from "./helpers/fixture.js";

// Secret-shaped test values are built at run time so no real-looking token sits in the source.
const fakeApiKey = (): string => ["sk", "ant", "x".repeat(30)].join("-");
const fakeGithubToken = (): string => `ghp_${"y".repeat(36)}`;
const fakeBearer = (): string => `Bearer ${"z".repeat(24)}`;

describe("JsonlLog", () => {
  let dir: string;
  let path: string;
  const fixedNow = (): Date => new Date("2026-12-17T10:20:30.456Z");
  beforeEach(() => {
    dir = makeTempDir("jsonl");
    path = join(dir, "nested", "run.jsonl");
  });
  afterEach(() => {
    removeDir(dir);
  });

  it("writes one JSON object per line with the standard fields", () => {
    const log = new JsonlLog(path, { runId: "run1", campaign: "camp", now: fixedNow });
    log.append("step.executed", { step: "verify", attempt: 1 }, "wi_1");
    log.append("campaign.finished");
    log.close();
    const lines = readFileSync(path, "utf8").split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: "2026-12-17T10:20:30.456Z",
      run_id: "run1",
      campaign: "camp",
      item: "wi_1",
      event: "step.executed",
      step: "verify",
      attempt: 1,
    });
    expect(JSON.parse(lines[1] ?? "")).not.toHaveProperty("item");
  });

  it("does not let fields override the standard ones", () => {
    const log = new JsonlLog(path, { runId: "run1", campaign: "camp", now: fixedNow });
    log.append("real", { event: "fake", run_id: "fake", ts: "fake" });
    log.close();
    const record = JSON.parse(readFileSync(path, "utf8").trim()) as Record<string, unknown>;
    expect(record.event).toBe("real");
    expect(record.run_id).toBe("run1");
    expect(record.ts).toBe("2026-12-17T10:20:30.456Z");
  });

  it("redacts secrets in values, keys and nested data", () => {
    const apiKey = fakeApiKey();
    const token = fakeGithubToken();
    const bearer = fakeBearer();
    const log = new JsonlLog(path, { runId: "run1", campaign: "camp", now: fixedNow });
    log.append("e", { message: `using ${apiKey}`, nested: { list: [bearer], [token]: 1 } });
    log.close();
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain(apiKey);
    expect(raw).not.toContain(token);
    expect(raw).not.toContain("z".repeat(24));
    expect(raw).toContain("[REDACTED]");
    expect(readJsonl(path).records).toHaveLength(1);
  });

  it("keeps an unterminated private key from breaking the line", () => {
    const log = new JsonlLog(path, { runId: "run1", campaign: "camp", now: fixedNow });
    log.append("e", { key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq", after: "x" });
    log.close();
    const read = readJsonl(path);
    expect(read.tornLastLine).toBe(false);
    expect(read.records).toHaveLength(1);
    expect(readFileSync(path, "utf8")).not.toContain("MIIEvQIBADANBgkq");
  });

  it("appends across reopen", () => {
    const first = new JsonlLog(path, { runId: "run1", campaign: "camp", now: fixedNow });
    first.append("one");
    first.close();
    const second = new JsonlLog(path, { runId: "run2", campaign: "camp", now: fixedNow });
    second.append("two");
    second.close();
    expect(readJsonl(path).records.map((record) => [record.run_id, record.event])).toEqual([
      ["run1", "one"],
      ["run2", "two"],
    ]);
  });
});

describe("readJsonl", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = makeTempDir("jsonl-read");
    path = join(dir, "run.jsonl");
  });
  afterEach(() => {
    removeDir(dir);
  });

  const line = (event: string): string =>
    JSON.stringify({ ts: "2026-12-17T00:00:00.000Z", run_id: "r", campaign: "c", event });

  it("returns nothing for a missing file", () => {
    expect(readJsonl(path)).toEqual({ records: [], tornLastLine: false, corruptLines: 0 });
  });

  it("reports and skips a torn last line", () => {
    writeFileSync(path, `${line("a")}\n${line("b")}\n{"ts":"2026-12-17T00:0`);
    const read = readJsonl(path);
    expect(read.records.map((record) => record.event)).toEqual(["a", "b"]);
    expect(read.tornLastLine).toBe(true);
    expect(read.tornLastLineText).toBe('{"ts":"2026-12-17T00:0');
    expect(read.corruptLines).toBe(0);
  });

  it("counts corrupt lines in the middle separately", () => {
    writeFileSync(path, `${line("a")}\nnot json\n${line("c")}\n`);
    const read = readJsonl(path);
    expect(read.records.map((record) => record.event)).toEqual(["a", "c"]);
    expect(read.tornLastLine).toBe(false);
    expect(read.corruptLines).toBe(1);
  });

  it("keeps a complete last record that only lacks its newline", () => {
    writeFileSync(path, `${line("a")}\n${line("b")}`);
    const read = readJsonl(path);
    expect(read.records).toHaveLength(2);
    expect(read.tornLastLine).toBe(false);
  });

  it("starts a new line after a torn tail when appending again", () => {
    writeFileSync(path, `${line("a")}\n{"ts":"2026-1`);
    const log = new JsonlLog(path, { runId: "r2", campaign: "c" });
    expect(log.repairedTornTail).toBe(true);
    log.append("after");
    log.close();
    const read = readJsonl(path);
    expect(read.records.map((record) => record.event)).toEqual(["a", "after"]);
    expect(read.corruptLines).toBe(1);
    expect(read.tornLastLine).toBe(false);
  });

  it("does not repair a clean file", () => {
    appendFileSync(path, `${line("a")}\n`);
    const log = new JsonlLog(path, { runId: "r2", campaign: "c" });
    expect(log.repairedTornTail).toBe(false);
    log.close();
  });
});
