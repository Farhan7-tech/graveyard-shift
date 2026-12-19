/**
 * The crew's run log and its live view.
 *
 * Every stage writes structured events to run.jsonl (redacted, one fsynced line each). The same events, as they
 * are written, are shown on standard output as readable lines with a UTC time. Nothing is shown that was not
 * logged, except the Java code the Writer produced, which is shown but kept out of the log.
 */
import { redactSecrets } from "../env.js";
import { JsonlLog, type JsonlLogOptions, type LogFields } from "../log/jsonl.js";

type Print = (line: string) => void;

/** Time of day in UTC with milliseconds, e.g. "15:44:30.123Z". */
export function utcClock(date: Date): string {
  return `${date.toISOString().slice(11, 23)}Z`;
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "?";
}

function plain(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : str(value);
}

function usd(value: unknown): string {
  return typeof value === "number" ? `$${value.toFixed(4)}` : "unknown";
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** " (value)" for a value that is present, otherwise nothing. */
function parenthesized(value: unknown): string {
  if (value === null || value === undefined) return "";
  return ` (${str(value)})`;
}

/** ": value" for a value that is present and not empty, otherwise nothing. */
function colonDetail(value: unknown): string {
  if (value === "" || value === undefined) return "";
  return `: ${str(value)}`;
}

function triageLines(f: Record<string, unknown>): string[] {
  const head = `triage     decision ${str(f["decision"])}${parenthesized(f["defer_reason"])}`;
  const assessments = list(f["assessments"]).map((a) => {
    const x = record(a);
    return `           ${str(x["key"]).slice(0, 10)} ${str(x["assessment"])}: ${str(x["reason"])}`;
  });
  return [head, ...assessments];
}

function verdictLines(f: Record<string, unknown>): string[] {
  const outcome = f["passed"] === true ? "passed" : `rejected at stage ${str(f["stage"])}`;
  const lines = [`verify     round ${str(f["round"])} ${outcome}`];
  const nonKilling = list(f["nonKillingTests"]);
  if (nonKilling.length > 0) {
    lines.push(`           new test method(s) that kill nothing new (information only): ${nonKilling.map(str).join(", ")}`);
  }
  return lines;
}

function ruleLine(f: Record<string, unknown>): string {
  const mark = f["passed"] === true ? "[PASS]" : "[FAIL]";
  return `${mark} ${str(f["rule"])}${colonDetail(f["detail"])}`;
}

function mutationLine(f: Record<string, unknown>): string {
  const killed = f["killed_by_new_test"] === true ? " (killed by the new test)" : "";
  return `mutation   ${str(f["key"])} ${str(f["class"])} line ${str(f["line"])} ${str(f["mutator"])}: ${str(f["before"])} -> ${str(f["after"])}${killed}`;
}

function dispositionLine(f: Record<string, unknown>): string {
  const reasons = list(f["reasons"]);
  const detail = reasons.length === 0 ? "" : `: ${reasons.map(str).join("; ")}`;
  return `item       ${str(f["disposition"])}${detail}`;
}

/** One or more display lines for an event, or none when the event is not part of the live view. */
export function describeEvent(event: string, f: Record<string, unknown>): string[] {
  switch (event) {
    case "scout.selected":
      return [`scout      cluster ${str(f["cluster"])}: ${str(f["class"])}#${str(f["method"])}, ${str(f["mutations"])} mutation(s), ${str(f["already_killed"])} already killed`];
    case "triage.completed":
      return triageLines(f);
    case "writer.started":
      return [`writer     round ${str(f["round"])} started`];
    case "writer.tool":
      return [`writer     tool ${str(f["tool"])} ${f["path"] === null ? "" : str(f["path"])}`.trimEnd()];
    case "writer.completed":
      return [`writer     round ${str(f["round"])} ${str(f["outcome"])} (session ${str(f["session"])}, cost ${usd(f["cost_usd"])})`];
    case "writer.adopted":
      return [`writer     adopted the finished round ${str(f["round"])} of a dead run (session ${str(f["session"])})`];
    case "writer.outcome_unknown":
      return [`writer     outcome of round ${str(f["round"])} unknown after a crash; cost kept as unknown, one new attempt follows`];
    case "verify.phase":
      return [`verify     ${str(f["phase"])}: ${str(f["result"])} in ${str(f["seconds"])} s${f["reused"] === true ? " (reused)" : ""}`];
    case "verify.rule":
      return [ruleLine(f)];
    case "verify.verdict":
      return verdictLines(f);
    case "mutation.result":
      return [mutationLine(f)];
    case "audit.assertion":
      return [`audit      ${str(f["id"])} line ${str(f["line"])}: ${str(f["disposition"])} (${str(f["source"])})`];
    case "audit.completed":
      return [`audit      overall ${str(f["overall"])}${parenthesized(f["fail_closed_reason"])}`];
    case "certificate.created":
      return [`certify    certificate ${str(f["id"])} commit ${str(f["commit"])}`];
    case "item.disposition":
      return [dispositionLine(f)];
    case "cost.recorded":
      return [`cost       ${str(f["agent"])} ${usd(f["cost_usd"])} (${str(f["cost_source"])}), charged ${usd(f["charged_usd"])}`];
    case "model.started":
    case "model.completed":
    case "model.reused":
    case "model.failed":
    case "model.outcome_unknown":
      return [`${event.padEnd(10)} ${str(f["agent"])} key ${str(f["key"])}`];
    case "model.native_tool_attempt":
      return [`warning    ${str(f["agent"])} made ${str(f["num_turns"])} CLI turns (${str(f["expected_turns"])} expected): a native tool was probably attempted`];
    case "triage.failed":
      return [`triage     the Triager failed (agent failure): ${list(f["reasons"]).map(str).join("; ")}`];
    case "triage.correction":
      return [`triage     one correction turn: ${list(f["problems"]).map(str).join("; ")}`];
    case "route.chosen":
      return [`route      ${str(f["from"])} -> ${str(f["to"])}: ${str(f["reason"])}`];
    case "campaign.started":
    case "campaign.finished":
    case "campaign.stopped":
    case "item.started":
    case "item.resumed":
    case "item.completed":
    case "item.failed":
      return [`${event.padEnd(10)} ${["key", "reason", "error", "counts"].map((k) => plain(f[k])).filter((s) => s !== "").join(" ")}`.trimEnd()];
    default:
      return [];
  }
}

/** A JsonlLog that also prints the events it writes. */
export class CrewLog extends JsonlLog {
  readonly #print: Print;

  constructor(path: string, options: JsonlLogOptions, print: Print) {
    super(path, options);
    this.#print = print;
  }

  override append(event: string, fields: LogFields = {}, item?: string): void {
    super.append(event, fields, item);
    const clock = utcClock(new Date());
    for (const line of describeEvent(event, fields as Record<string, unknown>)) {
      // The rule lines start with [PASS] or [FAIL]; every other line starts with the time.
      this.#print(redactSecrets(line.startsWith("[") ? line : `${clock}  ${line}`));
    }
  }

  /** Shows text that is not logged (the Writer's Java code). Redacted like everything else. */
  display(lines: readonly string[]): void {
    for (const line of lines) this.#print(redactSecrets(line));
  }
}

/**
 * Index of the first line after a leading license header (a block comment that mentions a license, and the blank
 * lines behind it), or 0 when the file does not start with one.
 */
export function afterLicenseHeader(lines: readonly string[]): number {
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first < 0 || !(lines[first] ?? "").trimStart().startsWith("/*")) return 0;
  const close = lines.findIndex((l, i) => i >= first && l.includes("*/"));
  if (close < 0 || !lines.slice(first, close + 1).some((l) => /licen[sc]e/i.test(l))) return 0;
  let next = close + 1;
  while (next < lines.length && (lines[next] ?? "").trim() === "") next += 1;
  return next;
}

/** The code a Writer round produced, framed for the live view: without the license header, with the file's real line numbers. */
export function codeBlock(title: string, code: string): string[] {
  const all = code.replaceAll("\r\n", "\n").trimEnd().split("\n");
  const start = afterLicenseHeader(all);
  const body = all.slice(start);
  return [`----- ${title} -----`, ...body.map((l, i) => `${String(start + i + 1).padStart(4)} | ${l}`), "----- end -----"];
}
