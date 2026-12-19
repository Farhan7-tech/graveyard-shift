/**
 * Sanitizes a raw run.jsonl for publication. The raw log is only read. Absolute home paths become <HOME>, private host
 * names become <HOST>. A string that looks like a credential is never replaced or dropped: the whole run fails and
 * nothing is written, because a log that was silently edited is not the log that ran.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { writeFileAtomic } from "../../src/fs/atomic.js";
import { credentialRulesIn, REPLACEMENT_RULES } from "./leaks.js";

/** A raw log that cannot be sanitized (not JSONL, a refused path, a changed input). */
export class SanitizeError extends Error {
  override name: string = "SanitizeError";
}

export interface CredentialFinding {
  /** 1-based line number in the raw log. */
  readonly line: number;
  readonly rule: string;
}

/** Credential-shaped strings were found. Carries rule ids and line numbers only, never the matched text. */
export class CredentialFoundError extends SanitizeError {
  override name = "CredentialFoundError";
  readonly findings: readonly CredentialFinding[];
  constructor(findings: readonly CredentialFinding[]) {
    const where = findings.slice(0, 20).map((f) => `line ${f.line} (${f.rule})`).join(", ");
    super(`Refusing to sanitize: ${findings.length} credential-like string(s) found: ${where}${findings.length > 20 ? ", ..." : ""}. Nothing was written.`);
    this.findings = findings;
  }
}

export interface RuleCount {
  readonly id: string;
  readonly description: string;
  readonly replacements: number;
}

export interface SanitizeResult {
  readonly text: string;
  /** Non-blank lines of the raw log. */
  readonly recordsIn: number;
  /** Non-blank lines of the sanitized text. */
  readonly recordsOut: number;
  readonly rules: readonly RuleCount[];
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Every string leaf and object key of a parsed JSON value. */
function stringsOf(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) stringsOf(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, member] of Object.entries(value)) {
      out.push(key);
      stringsOf(member, out);
    }
  }
}

function parseObject(line: string, number: number, what: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new SanitizeError(`${what} line ${number} is not valid JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SanitizeError(`${what} line ${number} is not a JSON object.`);
  }
  return parsed;
}

/** The credential rules matching a line, on its raw text and on its decoded strings (escapes undone). */
function credentialRulesOfLine(line: string, parsed: unknown): string[] {
  const found = new Set(credentialRulesIn(line));
  const strings: string[] = [];
  stringsOf(parsed, strings);
  for (const text of strings) for (const rule of credentialRulesIn(text)) found.add(rule);
  return [...found];
}

/**
 * Sanitizes the text of a run log. Line structure is kept: every line stays one line, blank lines stay blank, the final
 * newline stays. Throws {@link CredentialFoundError} when anything looks like a credential and {@link SanitizeError}
 * when a line is not a JSON object (before or after the replacements).
 */
export function sanitizeRunLog(raw: string): SanitizeResult {
  const lines = raw.split("\n");
  const findings: CredentialFinding[] = [];
  let recordsIn = 0;
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    recordsIn += 1;
    const parsed = parseObject(line, index + 1, "The raw log");
    for (const rule of credentialRulesOfLine(line, parsed)) findings.push({ line: index + 1, rule });
  });
  if (findings.length > 0) throw new CredentialFoundError(findings);

  const counts = new Map<string, number>(REPLACEMENT_RULES.map((rule) => [rule.id, 0]));
  let recordsOut = 0;
  const out = lines.map((line, index) => {
    if (line.trim() === "") return line;
    let next = line;
    for (const rule of REPLACEMENT_RULES) {
      next = next.replace(rule.expression(), () => {
        counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1);
        return rule.placeholder;
      });
    }
    parseObject(next, index + 1, "The sanitized log");
    recordsOut += 1;
    return next;
  });
  if (recordsOut !== recordsIn || out.length !== lines.length) {
    throw new SanitizeError(`The record count changed (${recordsIn} in, ${recordsOut} out); nothing was written.`);
  }
  return {
    text: out.join("\n"),
    recordsIn,
    recordsOut,
    rules: REPLACEMENT_RULES.map((rule) => ({ id: rule.id, description: rule.description, replacements: counts.get(rule.id) ?? 0 })),
  };
}

export interface SanitizeFileOptions {
  readonly inPath: string;
  readonly outPath: string;
  readonly reportPath: string;
}

export interface SanitizeFileResult extends SanitizeResult {
  readonly inputSha256: string;
  readonly outputSha256: string;
  readonly report: string;
}

/** The Markdown report. File names are base names only: the report is published and must not carry a local path. */
export function renderSanitizeReport(input: { readonly inputName: string; readonly outputName: string; readonly inputSha256: string; readonly outputSha256: string; readonly result: SanitizeResult }): string {
  const { result } = input;
  const total = result.rules.reduce((sum, rule) => sum + rule.replacements, 0);
  return [
    "# Run log sanitization report",
    "",
    `- Input: \`${input.inputName}\``,
    `- Output: \`${input.outputName}\``,
    `- Input sha256 (raw): \`${input.inputSha256}\``,
    `- Output sha256 (sanitized): \`${input.outputSha256}\``,
    `- Records in: ${result.recordsIn}`,
    `- Records out: ${result.recordsOut}`,
    `- Credential-like strings found: 0 (any would have failed the run without writing)`,
    "",
    "The input was not modified: it was only read, and its sha256 was computed again after the output was written and is the same.",
    "",
    "## Rules",
    "",
    "| Rule | Replacements | Description |",
    "| --- | ---: | --- |",
    ...result.rules.map((rule) => `| ${rule.id} | ${rule.replacements} | ${rule.description.replace(/\|/g, "\\|")} |`),
    `| **total** | **${total}** | |`,
    "",
  ].join("\n");
}

/**
 * Reads `inPath`, writes the sanitized copy to `outPath` and the report to `reportPath`. Refuses to overwrite anything and
 * to write over the input. Nothing is written when the log holds a credential-like string.
 */
export function sanitizeRunLogFile(options: SanitizeFileOptions): SanitizeFileResult {
  const inPath = resolve(options.inPath);
  const outPath = resolve(options.outPath);
  const reportPath = resolve(options.reportPath);
  if (new Set([inPath, outPath, reportPath]).size !== 3) throw new SanitizeError("--in, --out and --report must be three different files.");
  if (!existsSync(inPath)) throw new SanitizeError(`The input ${options.inPath} does not exist.`);
  for (const [flag, path] of [["--out", outPath], ["--report", reportPath]] as const) {
    if (existsSync(path)) throw new SanitizeError(`${flag} ${path} already exists; a sanitized copy never overwrites anything.`);
  }
  const rawBytes = readFileSync(inPath);
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    throw new SanitizeError("The input is not valid UTF-8.");
  }
  const result = sanitizeRunLog(raw);
  const inputSha256 = sha256(rawBytes);
  const outputBytes = Buffer.from(result.text, "utf8");
  const outputSha256 = sha256(outputBytes);
  writeFileAtomic(outPath, outputBytes);
  if (sha256(readFileSync(inPath)) !== inputSha256) throw new SanitizeError("The input changed while it was being sanitized; the output must not be used.");
  const report = renderSanitizeReport({ inputName: basename(inPath), outputName: basename(outPath), inputSha256, outputSha256, result });
  writeFileAtomic(reportPath, report);
  return { ...result, inputSha256, outputSha256, report };
}
