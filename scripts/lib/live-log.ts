import { join } from "node:path";
import { readJsonl, type LogRecord } from "../../src/log/jsonl.js";

/** The coordinator's run-log events the drill shows while it runs. */
const SHOWN_EVENTS: ReadonlySet<string> = new Set([
  "campaign.started",
  "item.started",
  "item.resumed",
  "item.skipped",
  "step.executed",
  "step.reused",
  "checkpoint.saved",
  "drill.hold",
  "attempt.unknown",
  "effect.created",
  "effect.reused",
  "item.completed",
  "campaign.finished",
]);

/** Time of day in UTC with milliseconds, e.g. "15:44:30.123Z". */
export function utcClock(date: Date): string {
  return `${date.toISOString().slice(11, 23)}Z`;
}

function show(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "?";
}

/** One short line for a real log record, or undefined when the record is not one of the shown events. */
export function describeRecord(record: LogRecord): string | undefined {
  if (!SHOWN_EVENTS.has(record.event)) {
    return undefined;
  }
  const detail: string[] = [];
  switch (record.event) {
    case "campaign.started":
      detail.push(`pid ${show(record.pid)}`);
      break;
    case "item.started":
    case "item.completed":
      detail.push(show(record.key));
      break;
    case "item.resumed":
      detail.push(show(record.key), `from ${show(record.phase)} (superstep ${show(record.superstep)})`);
      break;
    case "item.skipped":
      detail.push(show(record.key), `(${show(record.reason)})`);
      break;
    case "step.executed":
    case "step.reused":
    case "attempt.unknown":
      detail.push(`step ${show(record.step)}`, `attempt ${show(record.attempt)}`);
      break;
    case "checkpoint.saved":
      detail.push(`step ${show(record.step)}`);
      break;
    case "drill.hold":
      detail.push(`step ${show(record.step)}`, `point ${show(record.point)}`);
      break;
    case "effect.created":
    case "effect.reused":
      detail.push(show(record.ref));
      break;
    case "campaign.finished":
      detail.push(JSON.stringify(record.counts ?? null));
      break;
    default:
      break;
  }
  return `${utcClock(new Date(record.ts))}  ${[record.event, ...detail].join(" ")}`;
}

/** True for campaign-level records and for records of the watched item. */
function isWatched(record: LogRecord, watchedItem: string): boolean {
  return record.item === undefined || record.item === watchedItem;
}

/**
 * Prints the coordinator's real run.jsonl records as they are appended, each exactly once, read through the
 * normal log reader. Only campaign records and records of one item are shown. The poll timer is cleared by
 * {@link LiveLog.stop}.
 */
export class LiveLog {
  readonly #logPath: string;
  readonly #watchedItem: string;
  readonly #print: (line: string) => void;
  readonly #indent: string;
  #seen = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(stateDir: string, watchedItem: string, print: (line: string) => void = console.log, indent = "  ") {
    this.#logPath = join(stateDir, "run.jsonl");
    this.#watchedItem = watchedItem;
    this.#print = print;
    this.#indent = indent;
  }

  /** Starts polling the log. */
  start(intervalMs = 100): void {
    if (this.#timer === undefined) {
      this.#timer = setInterval(() => this.flush(), intervalMs);
      this.#timer.unref();
    }
  }

  /** Stops polling and prints whatever was appended since the last read. */
  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.flush();
  }

  /** Prints the records appended since the last read. */
  flush(): void {
    const { records } = readJsonl(this.#logPath);
    for (; this.#seen < records.length; this.#seen += 1) {
      const record = records[this.#seen];
      if (record !== undefined && isWatched(record, this.#watchedItem)) {
        const line = describeRecord(record);
        if (line !== undefined) {
          this.#print(`${this.#indent}${line}`);
        }
      }
    }
  }

  /** Prints one of the drill's own actions, after everything the coordinator logged before it. */
  note(text: string): void {
    this.flush();
    this.#print(`${this.#indent}${utcClock(new Date())}  ${text}`);
  }
}
