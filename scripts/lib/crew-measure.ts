/**
 * Pure measurement code of the crew recovery drill. Every function reads facts that were collected from the run log
 * (run.jsonl), the SQLite ledgers, the cost ledger and Git; nothing here assumes an outcome. Each check carries what was
 * expected and what was actually measured, derived from the same numbers that decided it.
 */
import type { LogRecord } from "../../src/log/jsonl.js";

export interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: string;
  readonly actual: string;
}

function check(name: string, pass: boolean, expected: string, actual: string): Check {
  return { name, pass, expected, actual };
}

/** One coordinator process of the drill, as the drill observed it. */
export interface StartFacts {
  readonly index: number;
  /** The --hold given to this start; null for the start that runs to the end. */
  readonly hold: string | null;
  readonly pid: number;
  readonly spawnedAt: string;
  /** Event time of the real drill.hold record, when the hold was reached. */
  readonly holdAt: string | null;
  readonly killSentAt: string | null;
  readonly killConfirmedAt: string | null;
  readonly confirmedDead: boolean;
  readonly exitCode: number | null;
  readonly exitedAt: string | null;
}

export interface CostEntry {
  readonly callId: string;
  readonly agent: string;
  readonly chargedUsd: number;
  readonly costSource: string;
}

export interface ModelCallRow {
  readonly requestKey: string;
  readonly callId: string | null;
  readonly agent: string;
  readonly status: string;
}

export interface AttemptRow {
  readonly itemId: string;
  readonly step: string;
  readonly attempt: number;
  readonly status: string;
}

export interface BaselineFacts {
  /** Hash of the report file in the baseline attempt directory when the first coordinator was killed. */
  readonly hashAtKill: string | null;
  /** Hash of the report file of the latest completed baseline attempt at the end. */
  readonly hashFinal: string | null;
  /** The hash the completed baseline attempt recorded in its own result. */
  readonly recordedFinal: string | null;
  readonly attempts: number;
}

export interface DispositionRow {
  readonly itemId: string;
  readonly disposition: string;
  readonly commit: string | null;
}

export interface WorkItemRow {
  readonly id: string;
  readonly key: string;
  readonly status: string;
}

export interface GitFacts {
  readonly refs: readonly { readonly name: string; readonly commit: string }[];
  /** Commits between the base commit and each ref, by ref name. */
  readonly commitsAhead: Readonly<Record<string, number>>;
  readonly treeClean: boolean;
  readonly treeStatus: string;
  readonly headBefore: string;
  readonly headAfter: string;
}

export interface CertificateFacts {
  /** Directory names under certificates/ in the state directory. */
  readonly dirs: readonly string[];
  /** certificate_id of each certificate.json found. */
  readonly ids: readonly string[];
}

export interface MeasureInput {
  readonly records: readonly LogRecord[];
  readonly starts: readonly StartFacts[];
  readonly baseline: BaselineFacts;
  /** Cost entries read right after the last coordinator was killed. */
  readonly costsBeforeLastRestart: readonly CostEntry[];
  readonly costsFinal: readonly CostEntry[];
  readonly modelCalls: readonly ModelCallRow[];
  readonly attempts: readonly AttemptRow[];
  readonly workItems: readonly WorkItemRow[];
  readonly dispositions: readonly DispositionRow[];
  readonly certificates: CertificateFacts;
  readonly git: GitFacts;
  /** Names of containers of ours (name prefix) that are still running. */
  readonly containers: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Log helpers
// ---------------------------------------------------------------------------------------------

function text(record: LogRecord, field: string): string {
  const value = record[field];
  return typeof value === "string" ? value : "";
}

function num(record: LogRecord, field: string): number | null {
  const value = record[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The records of each coordinator process, in the order the processes first wrote. */
export function splitRuns(records: readonly LogRecord[]): LogRecord[][] {
  const order: string[] = [];
  const byRun = new Map<string, LogRecord[]>();
  for (const record of records) {
    let list = byRun.get(record.run_id);
    if (list === undefined) {
      list = [];
      byRun.set(record.run_id, list);
      order.push(record.run_id);
    }
    list.push(record);
  }
  return order.map((id) => byRun.get(id) ?? []);
}

function countBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function maxOf(counts: ReadonlyMap<string, number>): number {
  return Math.max(0, ...counts.values());
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const EPSILON = 1e-9;

function sameNumber(a: number, b: number): boolean {
  return Math.abs(a - b) <= EPSILON;
}

function usd(value: number): string {
  return value.toFixed(6);
}

function listOrNone(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ");
}

// ---------------------------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------------------------

/** Step executions that follow an earlier completion of the same step of the same item, as "<step>". */
export function repeatedAfterCompletion(records: readonly LogRecord[]): string[] {
  const completed = new Set<string>();
  const repeated: string[] = [];
  for (const record of records) {
    const id = `${record.item ?? ""}|${text(record, "step")}`;
    if (record.event === "step.completed") {
      completed.add(id);
    } else if (record.event === "step.executed" && completed.has(id)) {
      repeated.push(text(record, "step"));
    }
  }
  return repeated;
}

function baselineChecks(records: readonly LogRecord[], baseline: BaselineFacts): Check[] {
  const executed = records.filter((r) => r.event === "step.executed" && text(r, "step") === "baseline").length;
  const recovered = records.filter((r) => r.event === "attempt.recovered" && text(r, "step") === "baseline").length;
  const hashesMatch = baseline.hashAtKill !== null && baseline.hashAtKill === baseline.hashFinal && baseline.hashFinal === baseline.recordedFinal;
  return [
    check(
      "the baseline container phase ran exactly once",
      executed === 1 && baseline.attempts === 1,
      "1 step.executed for baseline and 1 attempt in the ledger",
      `${executed} step.executed, ${baseline.attempts} attempt(s) in the ledger, ${recovered} adoption(s) of the finished run`,
    ),
    check(
      "the stored baseline report hash is unchanged",
      hashesMatch,
      "hash at the first kill = hash of the final report = hash recorded by the step",
      `at kill ${shortHash(baseline.hashAtKill)}, final ${shortHash(baseline.hashFinal)}, recorded ${shortHash(baseline.recordedFinal)}`,
    ),
  ];
}

function shortHash(hash: string | null): string {
  return hash === null ? "none" : hash.slice(0, 12);
}

// ---------------------------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------------------------

export interface ModelMeasurements {
  readonly completedPerKey: Readonly<Record<string, number>>;
  readonly maxCompletedPerKey: number;
  readonly startedAfterCompleted: number;
  readonly reused: readonly { readonly agent: string; readonly key: string; readonly at: string }[];
  readonly duplicateCallIds: number;
  readonly maxCompletedRowsPerKey: number;
}

export function measureModelCalls(records: readonly LogRecord[], rows: readonly ModelCallRow[]): ModelMeasurements {
  const completed = records.filter((r) => r.event === "model.completed");
  const perKey = countBy(completed, (r) => text(r, "key"));
  const doneKeys = new Set<string>();
  let startedAfterCompleted = 0;
  for (const record of records) {
    const key = text(record, "key");
    if (record.event === "model.completed") {
      doneKeys.add(key);
    } else if (record.event === "model.started" && doneKeys.has(key)) {
      startedAfterCompleted += 1;
    }
  }
  const callIds = completed.map((r) => text(r, "call_id")).filter((id) => id !== "");
  const rowCounts = countBy(
    rows.filter((r) => r.status === "completed"),
    (r) => r.requestKey,
  );
  return {
    completedPerKey: Object.fromEntries(perKey),
    maxCompletedPerKey: maxOf(perKey),
    startedAfterCompleted,
    reused: records.filter((r) => r.event === "model.reused").map((r) => ({ agent: text(r, "agent"), key: text(r, "key"), at: r.ts })),
    duplicateCallIds: callIds.length - new Set(callIds).size,
    maxCompletedRowsPerKey: maxOf(rowCounts),
  };
}

function modelChecks(m: ModelMeasurements): Check[] {
  return [
    check(
      "every model request key has at most one completed paid call",
      m.maxCompletedPerKey <= 1 && m.maxCompletedRowsPerKey <= 1 && m.duplicateCallIds === 0,
      "at most 1 per key in the log and in the ledger, no call id twice",
      `most per key: ${m.maxCompletedPerKey} in the log, ${m.maxCompletedRowsPerKey} in the ledger; ${m.duplicateCallIds} call id(s) twice`,
    ),
    check(
      "no model.started after a completed call with the same key",
      m.startedAfterCompleted === 0,
      "0",
      String(m.startedAfterCompleted),
    ),
  ];
}

// ---------------------------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------------------------

export interface WriterRound {
  readonly round: number;
  readonly started: number;
  readonly completed: number;
  readonly adopted: number;
  readonly unknown: number;
  readonly sessions: readonly string[];
  readonly costEntries: number;
}

function roundOf(record: LogRecord): number | null {
  return num(record, "round");
}

function costRoundOf(callId: string): number | null {
  const match = /:r(\d+):a\d+$/.exec(callId);
  return match?.[1] === undefined ? null : Number(match[1]);
}

export function measureWriterRounds(records: readonly LogRecord[], costs: readonly CostEntry[]): WriterRound[] {
  const rounds = new Set<number>();
  for (const record of records) {
    const round = roundOf(record);
    if (round !== null && record.event.startsWith("writer.")) rounds.add(round);
  }
  const writerCosts = costs.filter((c) => c.agent === "writer");
  const result: WriterRound[] = [];
  for (const round of [...rounds].sort((a, b) => a - b)) {
    const of = (event: string): LogRecord[] => records.filter((r) => r.event === event && roundOf(r) === round);
    const finished = [...of("writer.completed"), ...of("writer.adopted")];
    const sessions = finished.map((r) => text(r, "session")).filter((s) => s !== "");
    result.push({
      round,
      started: of("writer.started").length,
      completed: of("writer.completed").length,
      adopted: of("writer.adopted").length,
      unknown: of("writer.outcome_unknown").length,
      sessions,
      costEntries: writerCosts.filter((c) => costRoundOf(c.callId) === round).length,
    });
  }
  return result;
}

function describeRound(r: WriterRound): string {
  return `round ${r.round}: ${r.started} started, ${r.completed} completed, ${r.adopted} adopted, ${new Set(r.sessions).size} session(s), ${r.unknown} unknown, ${r.costEntries} cost entry(ies)`;
}

function roundIsSingle(r: WriterRound): boolean {
  return r.started === 1 && new Set(r.sessions).size === 1 && r.completed + r.adopted === 1 && r.unknown === 0 && r.costEntries === 1;
}

/** The writer round a drill.hold at the writer step interrupted: the latest writer-r<N> step started before it in that run. */
export function interruptedWriterRound(run: readonly LogRecord[]): number | null {
  const holdIndex = run.findIndex((r) => r.event === "drill.hold" && text(r, "step") === "writer");
  if (holdIndex < 0) return null;
  for (let i = holdIndex - 1; i >= 0; i -= 1) {
    const step = text(run[i] as LogRecord, "step");
    const match = /^writer-r(\d+)$/.exec(step);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

function writerChecks(rounds: readonly WriterRound[], runs: readonly LogRecord[][]): Check[] {
  const checks: Check[] = [
    check(
      "exactly one Tirion writer session per round",
      rounds.length > 0 && rounds.every(roundIsSingle),
      "per round: 1 start, 1 finished session, 1 cost entry, 0 unknown",
      rounds.length === 0 ? "no writer round was logged" : rounds.map(describeRound).join("; "),
    ),
  ];
  const heldRun = runs.findIndex((run) => run.some((r) => r.event === "drill.hold" && text(r, "step") === "writer"));
  if (heldRun >= 0) {
    const round = interruptedWriterRound(runs[heldRun] ?? []);
    const later = runs.slice(heldRun + 1).flat();
    const restarted = later.filter((r) => r.event === "writer.started" && roundOf(r) === round).length;
    const adopted = later.filter((r) => r.event === "writer.adopted" && roundOf(r) === round).length;
    checks.push(
      check(
        "the finished writer session was adopted after the kill, not repeated",
        round !== null && adopted === 1 && restarted === 0,
        `round ${round ?? "?"}: 1 writer.adopted and 0 writer.started after the kill`,
        `${adopted} writer.adopted, ${restarted} writer.started after the kill`,
      ),
    );
  }
  return checks;
}

// ---------------------------------------------------------------------------------------------
// Verifier phases
// ---------------------------------------------------------------------------------------------

function verifyChecks(runs: readonly LogRecord[][], attempts: readonly AttemptRow[]): Check[] {
  const all = runs.flat();
  const repeated = repeatedAfterCompletion(all);
  const verifyRepeated = repeated.filter((s) => s.startsWith("verify-r"));
  const lastRun = runs[runs.length - 1] ?? [];
  const earlier = runs.slice(0, -1).flat();
  const completedBefore = new Set(earlier.filter((r) => r.event === "step.completed" && text(r, "step").startsWith("verify-r")).map((r) => text(r, "step")));
  const rerun = lastRun.filter((r) => r.event === "step.executed" && completedBefore.has(text(r, "step"))).map((r) => text(r, "step"));
  const perStep = countBy(
    attempts.filter((a) => a.step.startsWith("verify-r")),
    (a) => `${a.itemId}|${a.step}`,
  );
  return [
    check(
      "completed verifier phases were not run again",
      verifyRepeated.length === 0 && rerun.length === 0 && maxOf(perStep) <= 1,
      "0 verify steps executed after completing; at most 1 attempt per verify step",
      `${verifyRepeated.length} repeated after completion (${listOrNone(verifyRepeated)}), ${rerun.length} re-executed after the last restart, most attempts of one verify step ${maxOf(perStep)}; ${completedBefore.size} completed before the last restart`,
    ),
    check(
      "no completed step of any kind was executed again",
      repeated.length === 0,
      "0",
      `${repeated.length} (${listOrNone(repeated)})`,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------
// Costs
// ---------------------------------------------------------------------------------------------

export interface CostMeasurements {
  readonly beforeLastRestartLedgerUsd: number;
  readonly beforeLastRestartUniqueCallsUsd: number;
  readonly finalLedgerUsd: number;
  readonly addedAfterRestartUsd: number;
  readonly addedByNewCallsUsd: number;
  readonly callsBefore: number;
  readonly callsFinal: number;
  readonly newCallIds: readonly string[];
  readonly recordedAgainAfterCompletion: readonly string[];
  readonly duplicateRecords: number;
}

interface Recorded {
  readonly callId: string;
  readonly chargedUsd: number;
}

function recordedCosts(records: readonly LogRecord[]): Recorded[] {
  return records
    .filter((r) => r.event === "cost.recorded")
    .map((r) => ({ callId: text(r, "call_id"), chargedUsd: num(r, "charged_usd") ?? Number.NaN }));
}

function uniqueByCall(entries: readonly Recorded[]): Map<string, number> {
  const unique = new Map<string, number>();
  for (const entry of entries) if (!unique.has(entry.callId)) unique.set(entry.callId, entry.chargedUsd);
  return unique;
}

export function measureCosts(runs: readonly LogRecord[][], before: readonly CostEntry[], final: readonly CostEntry[]): CostMeasurements {
  const lastRun = runs[runs.length - 1] ?? [];
  const earlier = recordedCosts(runs.slice(0, -1).flat());
  const latest = recordedCosts(lastRun);
  const earlierUnique = uniqueByCall(earlier);
  const beforeIds = new Set(before.map((e) => e.callId));
  const newEntries = final.filter((e) => !beforeIds.has(e.callId));
  const allRecorded = [...earlier, ...latest];
  return {
    beforeLastRestartLedgerUsd: sum(before.map((e) => e.chargedUsd)),
    beforeLastRestartUniqueCallsUsd: sum([...earlierUnique.values()]),
    finalLedgerUsd: sum(final.map((e) => e.chargedUsd)),
    addedAfterRestartUsd: sum(final.map((e) => e.chargedUsd)) - sum(before.map((e) => e.chargedUsd)),
    addedByNewCallsUsd: sum(newEntries.map((e) => e.chargedUsd)),
    callsBefore: before.length,
    callsFinal: final.length,
    newCallIds: newEntries.map((e) => e.callId),
    recordedAgainAfterCompletion: latest.filter((r) => earlierUnique.has(r.callId)).map((r) => r.callId),
    duplicateRecords: allRecorded.length - uniqueByCall(allRecorded).size,
  };
}

function costChecks(m: CostMeasurements, runs: readonly LogRecord[][], before: readonly CostEntry[]): Check[] {
  const lastRun = runs[runs.length - 1] ?? [];
  const recordedInLast = new Set(recordedCosts(lastRun).map((r) => r.callId));
  const newIds = new Set(m.newCallIds);
  const sameNew = recordedInLast.size === newIds.size && [...newIds].every((id) => recordedInLast.has(id));
  const earlierIds = new Set(recordedCosts(runs.slice(0, -1).flat()).map((r) => r.callId));
  const sameBefore = earlierIds.size === before.length && before.every((e) => earlierIds.has(e.callId));
  return [
    check(
      "the total charged before the last restart equals the sum of the unique calls",
      sameNumber(m.beforeLastRestartLedgerUsd, m.beforeLastRestartUniqueCallsUsd) && sameBefore,
      "cost ledger total = sum of the unique cost.recorded calls of the earlier runs, same call ids",
      `ledger ${usd(m.beforeLastRestartLedgerUsd)} USD over ${m.callsBefore} call(s), log ${usd(m.beforeLastRestartUniqueCallsUsd)} USD over ${earlierIds.size} call(s)`,
    ),
    check(
      "the final total adds only calls that had not completed",
      sameNumber(m.addedAfterRestartUsd, m.addedByNewCallsUsd) && sameNew && m.recordedAgainAfterCompletion.length === 0 && m.duplicateRecords === 0,
      "final - before = sum of the calls recorded only after the last restart; no earlier call recorded again",
      `added ${usd(m.addedAfterRestartUsd)} USD, new calls ${usd(m.addedByNewCallsUsd)} USD (${m.newCallIds.length} call(s)); ${m.recordedAgainAfterCompletion.length} earlier call(s) recorded again, ${m.duplicateRecords} duplicate record(s)`,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------
// Certificate, ref, commit and final state
// ---------------------------------------------------------------------------------------------

function clusterItems(items: readonly WorkItemRow[]): WorkItemRow[] {
  return items.filter((i) => i.key !== "baseline");
}

function describeTree(git: GitFacts): string {
  if (git.treeClean) return "clean";
  return `dirty: ${git.treeStatus.slice(0, 120)}`;
}

function gitChecks(input: MeasureInput, disposition: string | null): Check[] {
  const { git, certificates } = input;
  const accepted = disposition === "accepted";
  const created = input.records.filter((r) => r.event === "effect.created").length;
  const certificateEvents = new Set(input.records.filter((r) => r.event === "certificate.created").map((r) => text(r, "id")));
  const aheadValues = Object.values(git.commitsAhead);
  const itemCommit = input.dispositions[0]?.commit ?? null;
  const checks: Check[] = [];
  if (accepted) {
    const refCommit = git.refs[0]?.commit ?? null;
    checks.push(
      check(
        "exactly one certificate directory and one certificate id",
        certificates.dirs.length === 1 && new Set(certificates.ids).size === 1 && certificateEvents.size === 1 && [...certificateEvents][0] === certificates.ids[0],
        "1 directory, 1 id, the same id in the log",
        `${certificates.dirs.length} directory(ies), ${new Set(certificates.ids).size} id(s), ${certificateEvents.size} id(s) in the log`,
      ),
      check(
        "exactly one branch ref and one commit for the item",
        git.refs.length === 1 && aheadValues.length === 1 && aheadValues[0] === 1 && created === 1 && refCommit !== null && refCommit === itemCommit,
        "1 ref, 1 commit after the base, 1 effect.created, ref commit = recorded commit",
        `${git.refs.length} ref(s), ${aheadValues.join(",") || "no"} commit(s) after the base, ${created} effect.created, ref ${shortHash(refCommit)} vs recorded ${shortHash(itemCommit)}`,
      ),
    );
  } else {
    checks.push(
      check(
        "no certificate, ref or commit for an item that was not accepted",
        certificates.dirs.length === 0 && git.refs.length === 0 && created === 0 && certificateEvents.size === 0,
        `0 of each (no certificate expected for disposition ${disposition ?? "none"})`,
        `${certificates.dirs.length} certificate directory(ies), ${git.refs.length} ref(s), ${created} effect.created`,
      ),
    );
  }
  checks.push(
    check(
      "the target clone's working tree is clean and its HEAD did not move",
      git.treeClean && git.headBefore === git.headAfter,
      "empty git status, same HEAD",
      `${describeTree(git)}; HEAD ${shortHash(git.headBefore)} -> ${shortHash(git.headAfter)}`,
    ),
  );
  return checks;
}

function finalChecks(input: MeasureInput, runs: readonly LogRecord[][]): Check[] {
  const clusters = clusterItems(input.workItems);
  const row = input.dispositions[0];
  const clusterId = clusters[0]?.id ?? "";
  const completedEvents = input.records.filter((r) => r.event === "item.completed" && r.item === clusterId).length;
  const finished = (runs[runs.length - 1] ?? []).some((r) => r.event === "campaign.finished");
  const disposition = row?.disposition ?? "none";
  return [
    check(
      "the final disposition was reached",
      finished && input.dispositions.length === 1 && disposition !== "none" && disposition !== "infrastructure_error" && clusters[0]?.status === "completed",
      "campaign.finished in the last run, 1 disposition other than infrastructure_error, the work item completed",
      `campaign.finished ${finished ? "logged" : "missing"}, ${input.dispositions.length} disposition(s) (${disposition}), work item ${clusters[0]?.status ?? "missing"}`,
    ),
    check(
      "no item was lost or duplicated",
      clusters.length === 1 && row?.itemId === clusterId && completedEvents === 1 && input.workItems.filter((i) => i.key === "baseline").length === 1,
      "1 cluster item, 1 baseline item, 1 disposition row for it, 1 item.completed",
      `${clusters.length} cluster item(s), ${input.workItems.filter((i) => i.key === "baseline").length} baseline item(s), ${completedEvents} item.completed, disposition row ${row?.itemId === clusterId ? "matches" : "does not match"}`,
    ),
    check("no container of ours is left running", input.containers.length === 0, "0", `${input.containers.length} (${listOrNone(input.containers)})`),
  ];
}

// ---------------------------------------------------------------------------------------------
// Processes and timeline
// ---------------------------------------------------------------------------------------------

function wasKilled(start: StartFacts): boolean {
  return start.killSentAt !== null;
}

function describeStart(start: StartFacts | undefined): string {
  if (start === undefined) return "no start";
  const hold = start.holdAt === null ? "not seen" : "seen";
  const kill = wasKilled(start) ? "sent" : "not sent";
  return `hold ${hold}, kill ${kill}, ${start.confirmedDead ? "dead" : "not confirmed dead"}`;
}

function describeHolds(held: readonly StartFacts[], wrong: readonly StartFacts[]): string {
  if (wrong.length > 0) return `start(s) ${wrong.map((s) => s.index).join(",")} neither killed at the hold nor finished`;
  return `${held.filter(wasKilled).length} killed, ${held.filter((s) => !wasKilled(s)).length} finished before the hold`;
}

function describeEnd(last: StartFacts | undefined): string {
  if (last === undefined) return "no start";
  if (wasKilled(last)) return "killed";
  return `exit code ${String(last.exitCode)}`;
}

function processChecks(input: MeasureInput, runs: readonly LogRecord[][]): Check[] {
  const { starts } = input;
  const held = starts.filter((s) => s.hold !== null);
  const wrong = held.filter((s) => (wasKilled(s) ? !s.confirmedDead || s.holdAt === null : s.exitCode === null));
  const last = starts[starts.length - 1];
  const lastRun = runs[runs.length - 1] ?? [];
  const finalExit = last?.exitCode ?? null;
  return [
    check(
      "the first coordinator was killed at the baseline hold",
      starts[0] !== undefined && wasKilled(starts[0]) && starts[0].confirmedDead && starts[0].holdAt !== null,
      "drill.hold seen, SIGKILL sent, process confirmed dead",
      describeStart(starts[0]),
    ),
    check(
      "every later hold killed its coordinator, or the item had ended before reaching it",
      wrong.length === 0,
      "each held start: drill.hold seen and process confirmed dead, or the process finished by itself",
      describeHolds(held, wrong),
    ),
    check("one coordinator process, one run id", runs.length === starts.length, `${starts.length} run ids`, `${runs.length} run ids`),
    check(
      "the last coordinator finished with exit code 0",
      last !== undefined && !wasKilled(last) && finalExit === 0,
      "exit code 0",
      describeEnd(last),
    ),
    check(
      "the run log has campaign.started in every run",
      lastRun.some((r) => r.event === "campaign.started") && runs.every((run) => run.some((r) => r.event === "campaign.started")),
      "every run took the lease",
      `${runs.filter((run) => run.some((r) => r.event === "campaign.started")).length} of ${runs.length}`,
    ),
  ];
}

export interface RestartTimeline {
  readonly start: number;
  readonly hold: string | null;
  readonly spawned_at: string;
  readonly hold_event_at: string | null;
  readonly kill_sent_at: string | null;
  readonly kill_confirmed_at: string | null;
  readonly first_recovery_event: { readonly event: string; readonly at: string } | null;
  readonly first_new_work: { readonly event: string; readonly at: string } | null;
  readonly exited_at: string | null;
}

const RECOVERY_EVENTS: ReadonlySet<string> = new Set(["attempt.recovered", "attempt.adopted", "step.reused", "model.reused", "writer.adopted", "item.resumed"]);
const NEW_WORK_EVENTS: ReadonlySet<string> = new Set(["step.executed", "model.started", "writer.started"]);

function firstOf(run: readonly LogRecord[], events: ReadonlySet<string>): { event: string; at: string } | null {
  const found = run.find((r) => events.has(r.event));
  return found === undefined ? null : { event: found.event, at: found.ts };
}

export function buildTimeline(starts: readonly StartFacts[], runs: readonly LogRecord[][]): RestartTimeline[] {
  return starts.map((s, i) => {
    const run = runs[i] ?? [];
    const restart = i > 0;
    return {
      start: s.index,
      hold: s.hold,
      spawned_at: s.spawnedAt,
      hold_event_at: s.holdAt,
      kill_sent_at: s.killSentAt,
      kill_confirmed_at: s.killConfirmedAt,
      first_recovery_event: restart ? firstOf(run, RECOVERY_EVENTS) : null,
      first_new_work: restart ? firstOf(run, NEW_WORK_EVENTS) : null,
      exited_at: s.exitedAt,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Everything together
// ---------------------------------------------------------------------------------------------

export interface Measurement {
  readonly checks: Check[];
  readonly disposition: string | null;
  readonly model: ModelMeasurements;
  readonly writer: WriterRound[];
  readonly costs: CostMeasurements;
  readonly timeline: RestartTimeline[];
}

export function measure(input: MeasureInput): Measurement {
  const runs = splitRuns(input.records);
  const model = measureModelCalls(input.records, input.modelCalls);
  const writer = measureWriterRounds(input.records, input.costsFinal);
  const costs = measureCosts(runs, input.costsBeforeLastRestart, input.costsFinal);
  const disposition = input.dispositions[0]?.disposition ?? null;
  const checks = [
    ...processChecks(input, runs),
    ...baselineChecks(input.records, input.baseline),
    ...modelChecks(model),
    ...writerChecks(writer, runs),
    ...verifyChecks(runs, input.attempts),
    ...costChecks(costs, runs, input.costsBeforeLastRestart),
    ...gitChecks(input, disposition),
    ...finalChecks(input, runs),
  ];
  return { checks, disposition, model, writer, costs, timeline: buildTimeline(input.starts, runs) };
}

/** Evidence must not contain absolute local paths. */
export function assertNoAbsolutePaths(textOfEvidence: string): void {
  const match = /[A-Za-z]:\\\\|[A-Za-z]:\/[A-Za-z]|\/(?:home|Users|tmp|var|private)\//.exec(textOfEvidence);
  if (match !== null) {
    throw new Error(`Evidence contains an absolute path near "${match[0]}"; refusing to write it.`);
  }
}
