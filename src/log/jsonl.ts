import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, fstatSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecrets } from "../env.js";

/** A JSON value that can be written to the log. */
export type LogValue = string | number | boolean | null | LogValue[] | { [key: string]: LogValue | undefined };

export type LogFields = Record<string, LogValue | undefined>;

export interface JsonlLogOptions {
  readonly runId: string;
  readonly campaign: string;
  /** Clock override for tests. */
  readonly now?: () => Date;
}

export interface LogRecord {
  readonly ts: string;
  readonly run_id: string;
  readonly campaign: string;
  readonly item?: string;
  readonly event: string;
  readonly [field: string]: unknown;
}

/** Result of reading a JSONL file back, including damage left by a kill. */
export interface JsonlReadResult {
  readonly records: LogRecord[];
  /** True when the last line was not valid JSON (a write cut short by a kill). */
  readonly tornLastLine: boolean;
  /** Raw text of the torn last line, redacted, truncated to 200 characters. */
  readonly tornLastLineText?: string;
  /** Lines before the last one that were not valid JSON objects. */
  readonly corruptLines: number;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value)) {
      result[redactSecrets(key)] = redactValue(member);
    }
    return result;
  }
  return value;
}

/**
 * Append-only structured log: one JSON object per line, redacted, fsynced per line.
 * Fields named ts, run_id, campaign, item and event are set by the log and cannot be overridden.
 */
export class JsonlLog {
  readonly path: string;
  readonly runId: string;
  readonly campaign: string;
  /** True when the file ended in a partial line that this log terminated before appending. */
  readonly repairedTornTail: boolean;
  readonly #fd: number;
  readonly #now: () => Date;

  constructor(path: string, options: JsonlLogOptions) {
    this.path = path;
    this.runId = options.runId;
    this.campaign = options.campaign;
    this.#now = options.now ?? (() => new Date());
    mkdirSync(dirname(path), { recursive: true });
    const needsNewline = endsWithoutNewline(path);
    this.#fd = openSync(path, "a");
    this.repairedTornTail = needsNewline;
    if (needsNewline) {
      // A killed writer left a partial line; end it so the next record starts on its own line.
      writeSync(this.#fd, "\n");
      fsyncSync(this.#fd);
    }
  }

  /** Appends one record and fsyncs it before returning. */
  append(event: string, fields: LogFields = {}, item?: string): void {
    const record: Record<string, unknown> = {
      ...(redactValue(fields) as Record<string, unknown>),
      ts: this.#now().toISOString(),
      run_id: this.runId,
      campaign: this.campaign,
      ...(item === undefined ? {} : { item }),
      event,
    };
    const ordered: Record<string, unknown> = {
      ts: record.ts,
      run_id: record.run_id,
      campaign: record.campaign,
      ...(item === undefined ? {} : { item: record.item }),
      event: record.event,
    };
    for (const [key, value] of Object.entries(record)) {
      if (!(key in ordered)) {
        ordered[key] = value;
      }
    }
    let line = redactSecrets(JSON.stringify(ordered));
    if (!isJsonObject(line)) {
      // Redaction must never leave a line that cannot be parsed back.
      line = JSON.stringify({
        ts: ordered.ts,
        run_id: ordered.run_id,
        campaign: ordered.campaign,
        ...(item === undefined ? {} : { item }),
        event: "log.line_unrepresentable",
        original_event: redactSecrets(event),
      });
    }
    writeSync(this.#fd, `${line}\n`);
    fsyncSync(this.#fd);
  }

  close(): void {
    closeSync(this.#fd);
  }
}

function isJsonObject(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function endsWithoutNewline(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) {
      return false;
    }
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a JSONL log. A torn last line (no newline or invalid JSON, as left by a kill) is
 * reported and skipped; other invalid lines are counted and skipped.
 */
export function readJsonl(path: string): JsonlReadResult {
  if (!existsSync(path)) {
    return { records: [], tornLastLine: false, corruptLines: 0 };
  }
  const text = readFileSync(path, "utf8");
  const endsClean = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  if (endsClean) {
    lines.pop();
  }
  const records: LogRecord[] = [];
  let corruptLines = 0;
  let tornLastLine = false;
  let tornLastLineText: string | undefined;
  lines.forEach((line, index) => {
    const isLast = index === lines.length - 1;
    if (line.trim() === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    const valid = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    if (valid) {
      records.push(parsed as LogRecord);
    } else if (isLast) {
      tornLastLine = true;
      tornLastLineText = redactSecrets(line).slice(0, 200);
    } else {
      corruptLines += 1;
    }
  });
  return {
    records,
    tornLastLine,
    ...(tornLastLineText === undefined ? {} : { tornLastLineText }),
    corruptLines,
  };
}
