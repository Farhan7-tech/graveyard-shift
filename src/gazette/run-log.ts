/**
 * Facts read from run.jsonl: elapsed time, restarts, recoveries, warnings and the per-item timeline.
 * Nothing here is estimated; an absent log gives empty facts and the Gazette says so.
 */
import { readJsonl, type LogRecord } from "../log/jsonl.js";
import { secondsBetween } from "./format.js";

export interface StageTime {
  readonly step: string;
  readonly attempt: number;
  /** Null when the attempt never completed in the log. */
  readonly seconds: number | null;
}

export interface Handoff {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}

export interface ItemTimeline {
  readonly itemId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly stages: readonly StageTime[];
  readonly handoffs: readonly Handoff[];
}

export interface LogNote {
  readonly event: string;
  readonly item: string | null;
  readonly ts: string;
  readonly text: string;
}

export interface RunLogFacts {
  readonly present: boolean;
  readonly records: number;
  readonly tornLastLine: boolean;
  readonly corruptLines: number;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** The last lifecycle event is campaign.finished. */
  readonly finished: boolean;
  readonly wallSeconds: number | null;
  /** The crew phase's own span: from the first record to the last record of the last coordinator run before the Gatekeeper's first run (the whole log when there is none). */
  readonly crewSeconds: number | null;
  /** Sum over runs of the time between a run's first and last record. */
  readonly activeSeconds: number | null;
  readonly runs: number;
  readonly starts: number;
  /** Planned phase transitions: a new coordinator run after one that finished, whose first item is a Gatekeeper item. */
  readonly phaseTransitions: number;
  /** Crash recoveries: a new coordinator run after one that never recorded campaign.finished. */
  readonly crashRecoveries: number;
  /** Manual restarts: every other later start of the coordinator. */
  readonly restarts: number;
  readonly counts: Readonly<Record<string, number>>;
  /** Failures, parks, stops and warnings, in log order. */
  readonly notes: readonly LogNote[];
  readonly timelines: readonly ItemTimeline[];
}

/** Events counted in the incident report, each shown even when its count is zero. */
export const INCIDENT_EVENTS: readonly { readonly event: string; readonly label: string }[] = [
  { event: "item.resumed", label: "items resumed from a saved checkpoint" },
  { event: "attempt.unknown", label: "step attempts a dead run left open (outcome marked unknown)" },
  { event: "attempt.adopted", label: "step attempts adopted from a dead run" },
  { event: "attempt.discarded", label: "step attempts discarded" },
  { event: "step.reused", label: "finished steps reused instead of repeated" },
  { event: "writer.adopted", label: "Writer rounds adopted from a dead run" },
  { event: "writer.outcome_unknown", label: "Writer rounds whose outcome was unknown after a crash" },
  { event: "model.outcome_unknown", label: "model calls whose outcome was unknown after a crash" },
  { event: "model.failed", label: "model calls that failed" },
  { event: "log.torn_line_repaired", label: "torn log lines repaired" },
  { event: "effect.conflict", label: "git ref conflicts" },
  { event: "item.failed", label: "items that failed" },
  { event: "item.parked", label: "items parked" },
  { event: "campaign.stopped", label: "campaign stopped before the queue was empty" },
  { event: "model.native_tool_attempt", label: "warnings: a native tool was probably attempted" },
  { event: "drill.armed", label: "recovery-drill holds armed" },
];

const NOTE_EVENTS: ReadonlySet<string> = new Set(["item.failed", "item.parked", "campaign.stopped", "model.native_tool_attempt", "effect.conflict", "writer.outcome_unknown", "model.outcome_unknown"]);

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function noteText(r: LogRecord): string {
  switch (r.event) {
    case "item.failed":
      return text(r["error"]);
    case "item.parked":
    case "campaign.stopped":
      return text(r["reason"]);
    case "model.native_tool_attempt":
      return `${text(r["agent"])} made ${text(r["num_turns"])} CLI turns (${text(r["expected_turns"])} expected)`;
    case "effect.conflict":
      return `${text(r["ref"])} already points to ${text(r["existing"])}`;
    default:
      return text(r["agent"]) === "" ? r.event : `${text(r["agent"])}: ${r.event}`;
  }
}

function countEvents(records: readonly LogRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of records) counts[r.event] = (counts[r.event] ?? 0) + 1;
  return counts;
}

function notesOf(records: readonly LogRecord[]): LogNote[] {
  return records
    .filter((r) => NOTE_EVENTS.has(r.event))
    .map((r) => ({ event: r.event, item: r.item ?? null, ts: r.ts, text: noteText(r) }));
}

interface Span2 {
  first: string;
  last: string;
}

function runSpans(records: readonly LogRecord[]): Map<string, Span2> {
  const spans = new Map<string, Span2>();
  for (const r of records) {
    const span = spans.get(r.run_id);
    if (span === undefined) spans.set(r.run_id, { first: r.ts, last: r.ts });
    else span.last = r.ts;
  }
  return spans;
}

function activeSecondsOf(spans: ReadonlyMap<string, Span2>): number | null {
  let total = 0;
  for (const s of spans.values()) {
    const seconds = secondsBetween(s.first, s.last);
    if (seconds === null) return null;
    total += seconds;
  }
  return total;
}

/** The key prefix of the Gatekeeper's work items. */
const GATEKEEPER_KEY_PREFIX = "gatekeeper:";

export interface Lifecycle {
  readonly phaseTransitions: number;
  readonly crashRecoveries: number;
  readonly restarts: number;
}

function firstItemKey(run: readonly LogRecord[]): string | null {
  const started = run.find((r) => (r.event === "item.started" || r.event === "item.resumed") && typeof r["key"] === "string");
  return started === undefined ? null : text(started["key"]);
}

/**
 * Classifies every coordinator start after the first by what the previous run (in log order) did:
 * a planned phase transition when it ended with campaign.finished and the new run's first item key starts with
 * `gatekeeper:`; a crash recovery when it has no campaign.finished; a manual restart otherwise.
 */
export function classifyLifecycle(records: readonly LogRecord[]): Lifecycle {
  const order: string[] = [];
  const byRun = new Map<string, LogRecord[]>();
  for (const r of records) {
    const list = byRun.get(r.run_id);
    if (list === undefined) {
      order.push(r.run_id);
      byRun.set(r.run_id, [r]);
    } else list.push(r);
  }
  let phaseTransitions = 0;
  let crashRecoveries = 0;
  let restarts = 0;
  let previous: readonly LogRecord[] | undefined;
  for (const id of order) {
    const run = byRun.get(id) ?? [];
    if (previous !== undefined && run.some((r) => r.event === "campaign.started")) {
      if (!previous.some((r) => r.event === "campaign.finished")) crashRecoveries += 1;
      else if (firstItemKey(run)?.startsWith(GATEKEEPER_KEY_PREFIX) === true) phaseTransitions += 1;
      else restarts += 1;
    }
    previous = run;
  }
  return { phaseTransitions, crashRecoveries, restarts };
}

/** Time of the last record of the crew phase: the runs before the first later run whose first item is a Gatekeeper item. */
function crewEndedAt(records: readonly LogRecord[]): string | null {
  const order: string[] = [];
  const byRun = new Map<string, LogRecord[]>();
  for (const r of records) {
    const list = byRun.get(r.run_id);
    if (list === undefined) {
      order.push(r.run_id);
      byRun.set(r.run_id, [r]);
    } else list.push(r);
  }
  const gatekeeperAt = order.findIndex((id, index) => index > 0 && firstItemKey(byRun.get(id) ?? [])?.startsWith(GATEKEEPER_KEY_PREFIX) === true);
  const crewRuns = gatekeeperAt < 0 ? order : order.slice(0, gatekeeperAt);
  const last = byRun.get(crewRuns.at(-1) ?? "");
  return last?.at(-1)?.ts ?? null;
}

function lastLifecycle(records: readonly LogRecord[]): string | undefined {
  return records.findLast((r) => r.event === "campaign.started" || r.event === "campaign.finished" || r.event === "campaign.stopped")?.event;
}

/** Builds one item's timeline from its records, in log order. */
function timelineOf(itemId: string, records: readonly LogRecord[]): ItemTimeline {
  const open = new Map<string, string>();
  const stages: StageTime[] = [];
  const handoffs: Handoff[] = [];
  for (const r of records) {
    const key = `${text(r["step"])}#${text(r["attempt"])}`;
    if (r.event === "step.executed") {
      open.set(key, r.ts);
      stages.push({ step: text(r["step"]), attempt: Number(r["attempt"]) || 0, seconds: null });
    } else if (r.event === "step.completed") {
      const began = open.get(key);
      const index = stages.findLastIndex((s) => `${s.step}#${s.attempt}` === key);
      const stage = stages[index];
      if (began !== undefined && stage !== undefined) stages[index] = { ...stage, seconds: secondsBetween(began, r.ts) };
    } else if (r.event === "route.chosen") {
      handoffs.push({ from: text(r["from"]), to: text(r["to"]), reason: text(r["reason"]) });
    }
  }
  const first = records[0]?.ts ?? "";
  const last = records.at(-1)?.ts ?? first;
  return { itemId, startedAt: first, endedAt: last, stages, handoffs };
}

function timelinesOf(records: readonly LogRecord[]): ItemTimeline[] {
  const byItem = new Map<string, LogRecord[]>();
  for (const r of records) {
    if (typeof r.item !== "string") continue;
    const list = byItem.get(r.item) ?? [];
    list.push(r);
    byItem.set(r.item, list);
  }
  return [...byItem.entries()].map(([id, list]) => timelineOf(id, list)).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.itemId.localeCompare(b.itemId));
}

export function emptyRunLog(): RunLogFacts {
  return {
    present: false,
    records: 0,
    tornLastLine: false,
    corruptLines: 0,
    startedAt: null,
    endedAt: null,
    finished: false,
    wallSeconds: null,
    crewSeconds: null,
    activeSeconds: null,
    runs: 0,
    starts: 0,
    phaseTransitions: 0,
    crashRecoveries: 0,
    restarts: 0,
    counts: {},
    notes: [],
    timelines: [],
  };
}

/** Analyses already-read records. */
export function analyzeRecords(records: readonly LogRecord[], damage: { readonly tornLastLine: boolean; readonly corruptLines: number }): RunLogFacts {
  if (records.length === 0) return { ...emptyRunLog(), present: true, ...damage };
  const counts = countEvents(records);
  const spans = runSpans(records);
  const startedAt = records.find((r) => r.event === "campaign.started")?.ts ?? records[0]?.ts ?? null;
  const endedAt = records.at(-1)?.ts ?? null;
  const crewEnd = crewEndedAt(records);
  const starts = counts["campaign.started"] ?? 0;
  return {
    present: true,
    records: records.length,
    ...damage,
    startedAt,
    endedAt,
    finished: lastLifecycle(records) === "campaign.finished",
    wallSeconds: startedAt === null || endedAt === null ? null : secondsBetween(startedAt, endedAt),
    crewSeconds: startedAt === null || crewEnd === null ? null : secondsBetween(startedAt, crewEnd),
    activeSeconds: activeSecondsOf(spans),
    runs: spans.size,
    starts,
    ...classifyLifecycle(records),
    counts,
    notes: notesOf(records),
    timelines: timelinesOf(records),
  };
}

/** Reads and analyses a run.jsonl; an absent file gives empty facts with `present: false`. */
export function readRunLogFacts(path: string): RunLogFacts {
  const read = readJsonl(path);
  const exists = read.records.length > 0 || read.tornLastLine || read.corruptLines > 0;
  if (!exists) return emptyRunLog();
  return analyzeRecords(read.records, { tornLastLine: read.tornLastLine, corruptLines: read.corruptLines });
}
