import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialFoundError, SanitizeError, sanitizeRunLog, sanitizeRunLogFile } from "../../scripts/lib/run-log-sanitize.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

let dir: string;
beforeEach(() => {
  dir = makeTempDir("sanitize");
});
afterEach(() => removeDir(dir));

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const jsonl = (records: readonly unknown[]): string => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const RECORDS = [
  { ts: "2026-01-01T00:00:00Z", event: "run.started", cwd: "C:\\Users\\bob\\work\\graveyard-shift", note: "plain" },
  { ts: "2026-01-01T00:00:01Z", event: "step", linux: "/home/alice/.cache/x", mac: "/Users/carol/Library/y", forward: "C:/Users/dave/z", wsl: "/mnt/c/Users/erin/q" },
  { ts: "2026-01-01T00:00:02Z", event: "host", name: "ip-10-0-12-34", also: "ssh ip-172-31-5-6.ec2.internal" },
  // JSON nested in a JSON string: the backslashes are escaped twice.
  { ts: "2026-01-01T00:00:03Z", event: "nested", payload: JSON.stringify({ path: "C:\\Users\\frank\\a", other: "/home/gina/b" }) },
  { ts: "2026-01-01T00:00:04Z", event: "clean", text: "relative/home/dir and https://example.com/Users/x stay", redacted: "Bearer [REDACTED]" },
];

describe("sanitizeRunLog", () => {
  it("replaces every home path and private host name, in plain and JSON-escaped form, and keeps every line valid JSON", () => {
    const raw = jsonl(RECORDS);
    const result = sanitizeRunLog(raw);
    expect(result.text).not.toMatch(/bob|alice|carol|dave|erin|frank|gina|ip-10|ip-172/);
    const lines = result.text.split("\n");
    expect(lines).toHaveLength(raw.split("\n").length);
    const parsed = lines.filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toHaveLength(RECORDS.length);
    expect(parsed[0]?.["cwd"]).toBe("<HOME>\\work\\graveyard-shift");
    expect(parsed[1]).toMatchObject({ linux: "<HOME>/.cache/x", mac: "<HOME>/Library/y", forward: "<HOME>/z", wsl: "<HOME>/q" });
    expect(parsed[2]).toMatchObject({ name: "<HOST>", also: "ssh <HOST>.ec2.internal" });
    expect(JSON.parse(String(parsed[3]?.["payload"]))).toEqual({ path: "<HOME>\\a", other: "<HOME>/b" });
    expect(parsed[4]).toMatchObject({ text: "relative/home/dir and https://example.com/Users/x stay", redacted: "Bearer [REDACTED]" });
  });

  it("counts the replacements of each rule and the records", () => {
    const result = sanitizeRunLog(jsonl(RECORDS));
    const counts = Object.fromEntries(result.rules.map((r) => [r.id, r.replacements]));
    // bob, dave, erin and the nested frank use the Windows rule; alice, carol and the nested gina the Unix rule.
    expect(counts).toEqual({ "windows-home-path": 4, "unix-home-path": 3, "private-host-name": 2 });
    expect(result.recordsIn).toBe(RECORDS.length);
    expect(result.recordsOut).toBe(RECORDS.length);
  });

  it("keeps blank lines and the final newline, so the line count is unchanged", () => {
    const raw = `${JSON.stringify({ event: "a", p: "/home/x/y" })}\n\n${JSON.stringify({ event: "b" })}\n`;
    const text = sanitizeRunLog(raw).text;
    expect(text).toBe(`${JSON.stringify({ event: "a", p: "<HOME>/y" })}\n\n${JSON.stringify({ event: "b" })}\n`);
    expect(text.split("\n")).toHaveLength(raw.split("\n").length);
  });

  it("is a no-op on a log without anything to replace", () => {
    const raw = jsonl([{ event: "a" }, { event: "b", n: 1 }]);
    const result = sanitizeRunLog(raw);
    expect(result.text).toBe(raw);
    expect(result.rules.every((r) => r.replacements === 0)).toBe(true);
  });

  const CREDENTIALS: ReadonlyArray<readonly [string, string]> = [
    ["anthropic-or-openai-key", `sk-ant-api03-${"a1B2".repeat(8)}`],
    ["github-token", `ghp_${"a".repeat(36)}`],
    ["github-token", `gho_${"b".repeat(36)}`],
    ["github-token", `ghs_${"c".repeat(36)}`],
    ["github-fine-grained-token", `github_pat_${"d".repeat(40)}`],
    ["bearer-token", `Authorization: Bearer ${"e1".repeat(12)}`],
    ["aws-access-key-id", "AKIAABCDEFGHIJKLMNOP"],
  ];

  it.each(CREDENTIALS)("fails on a credential (%s) instead of replacing or dropping it", (rule, secret) => {
    const raw = jsonl([{ event: "ok" }, { event: "leak", text: `before ${secret} after` }]);
    let caught: unknown;
    try {
      sanitizeRunLog(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialFoundError);
    const findings = (caught as CredentialFoundError).findings;
    expect(findings).toContainEqual({ line: 2, rule });
    expect((caught as Error).message).not.toContain(secret);
  });

  it("finds a credential hidden behind a JSON escape", () => {
    const raw = `${JSON.stringify({ event: "x" })}\n{"event":"y","text":"\\u0067hp_${"f".repeat(36)}"}\n`;
    expect(() => sanitizeRunLog(raw)).toThrow(CredentialFoundError);
  });

  it("refuses a line that is not a JSON object", () => {
    expect(() => sanitizeRunLog(`${JSON.stringify({ event: "a" })}\n{"event":\n`)).toThrow(SanitizeError);
    expect(() => sanitizeRunLog("[1,2]\n")).toThrow(/not a JSON object/);
  });
});

describe("sanitizeRunLogFile", () => {
  const paths = () => ({ inPath: join(dir, "run.jsonl"), outPath: join(dir, "out", "run.sanitized.jsonl"), reportPath: join(dir, "out", "report.md") });

  it("writes the sanitized copy and the report, and never modifies the input", () => {
    const raw = jsonl(RECORDS);
    const p = paths();
    writeFileSync(p.inPath, raw);
    const result = sanitizeRunLogFile(p);

    expect(readFileSync(p.inPath, "utf8")).toBe(raw);
    const out = readFileSync(p.outPath, "utf8");
    expect(out).toBe(result.text);
    expect(out.split("\n")).toHaveLength(raw.split("\n").length);

    const report = readFileSync(p.reportPath, "utf8");
    expect(report).toBe(result.report);
    for (const rule of ["windows-home-path", "unix-home-path", "private-host-name"]) expect(report).toContain(rule);
    expect(report).toContain(sha(raw));
    expect(report).toContain(sha(out));
    expect(report).toContain(`Records in: ${RECORDS.length}`);
    expect(report).toContain(`Records out: ${RECORDS.length}`);
    expect(report).toContain("The input was not modified");
    // The published report carries no local path.
    expect(report).not.toContain(dir);
  });

  it("writes nothing when the log holds a credential", () => {
    const p = paths();
    writeFileSync(p.inPath, jsonl([{ event: "a" }, { event: "b", token: `ghp_${"z".repeat(36)}` }]));
    expect(() => sanitizeRunLogFile(p)).toThrow(CredentialFoundError);
    expect(existsSync(p.outPath)).toBe(false);
    expect(existsSync(p.reportPath)).toBe(false);
  });

  it("refuses to overwrite an output, to write over the input, and a missing input", () => {
    const p = paths();
    writeFileSync(p.inPath, jsonl([{ event: "a" }]));
    expect(() => sanitizeRunLogFile({ ...p, outPath: p.inPath })).toThrow(/different files/);
    expect(() => sanitizeRunLogFile({ ...p, inPath: join(dir, "missing.jsonl") })).toThrow(/does not exist/);
    sanitizeRunLogFile(p);
    expect(() => sanitizeRunLogFile(p)).toThrow(/already exists/);
  });
});
