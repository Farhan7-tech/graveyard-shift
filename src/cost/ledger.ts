/**
 * Append-only cost store with reservations, kept in its own SQLite file.
 *
 *  - `reserve(callId, worstCaseUsd)` refuses when spent + reserved + new would pass the limit.
 *  - `settle(record)` closes the reservation with the call's CostRecord. A call whose cost is unknown keeps
 *    its full reservation counted as spent and is reported separately as unknown, never as zero.
 *  - Opening balances (type "opening") carry earlier spend into a new campaign.
 *
 * Rows of `cost_entries` can be neither updated nor deleted (triggers abort both).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { AGENTS, CALL_OUTCOMES, COST_SOURCES, PROVIDERS, type CostRecord } from "../contracts.js";

export class CostLedgerError extends Error {
  override readonly name: string = "CostLedgerError";
}

/** A reservation would take spending past the limit. */
export class CostLimitExceededError extends CostLedgerError {
  override readonly name = "CostLimitExceededError";
  constructor(
    message: string,
    readonly spentUsd: number,
    readonly reservedUsd: number,
    readonly requestedUsd: number,
    readonly limitUsd: number,
  ) {
    super(message);
  }
}

export interface CostLedgerOptions {
  /** Hard limit in USD for spent + reserved. */
  readonly limitUsd: number;
  readonly now?: () => number;
  readonly busyTimeoutMs?: number;
  /** Opens the file for reading only (status): nothing is created or changed. */
  readonly readOnly?: boolean;
}

/** True for the message of a CostLimitExceededError: the call was refused for lack of budget, not because it failed. */
export function isBudgetRefusal(message: string): boolean {
  return message.includes("would pass the limit of");
}

export interface CostBucket {
  readonly calls: number;
  /** Sum of the costs the provider reported. */
  readonly knownUsd: number;
  readonly unknownCalls: number;
  /** What counts against the limit: known costs plus the full reservation of each unknown call. */
  readonly chargedUsd: number;
}

export interface CostSummary {
  readonly limitUsd: number;
  readonly openingUsd: number;
  /** Sum of reported call costs (opening balances excluded). */
  readonly totalKnownUsd: number;
  readonly unknownCount: number;
  /** Reservations kept as spent for calls with unknown cost. */
  readonly unknownChargedUsd: number;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly remainingUsd: number;
  /** Calls whose known cost was above their reservation, and by how much in total. */
  readonly overshootCalls: number;
  readonly overshootUsd: number;
  readonly byAgent: Readonly<Record<string, CostBucket>>;
  readonly byItem: Readonly<Record<string, CostBucket>>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cost_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('opening', 'call')),
  call_id TEXT NOT NULL UNIQUE,
  agent TEXT,
  item TEXT,
  provider TEXT,
  configured_model TEXT,
  served_models TEXT,
  session_id TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd REAL,
  cost_source TEXT NOT NULL CHECK (cost_source IN ('provider_reported', 'local_estimate', 'unknown', 'opening')),
  charged_usd REAL NOT NULL CHECK (charged_usd >= 0),
  started_at TEXT,
  finished_at TEXT,
  outcome TEXT,
  recorded_at TEXT NOT NULL,
  note TEXT
);
CREATE TRIGGER IF NOT EXISTS cost_entries_no_update BEFORE UPDATE ON cost_entries
BEGIN SELECT RAISE(ABORT, 'cost_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cost_entries_no_delete BEFORE DELETE ON cost_entries
BEGIN SELECT RAISE(ABORT, 'cost_entries is append-only'); END;
CREATE TABLE IF NOT EXISTS cost_reservations (
  call_id TEXT PRIMARY KEY,
  amount_usd REAL NOT NULL CHECK (amount_usd > 0),
  state TEXT NOT NULL CHECK (state IN ('open', 'settled', 'released')),
  reserved_at TEXT NOT NULL,
  closed_at TEXT
);
`;

type Row = Record<string, unknown>;

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function validateMoney(value: number, what: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new CostLedgerError(`${what} must be a finite number of at least 0, got ${String(value)}`);
  }
}

function validateCount(value: number | null, what: string): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new CostLedgerError(`${what} must be null or a non-negative integer`);
  }
}

function validateRecord(record: CostRecord): void {
  if (record.callId.trim() === "") throw new CostLedgerError("callId must not be empty");
  if (!(AGENTS as readonly string[]).includes(record.agent)) throw new CostLedgerError(`unknown agent ${record.agent}`);
  if (!(PROVIDERS as readonly string[]).includes(record.provider)) {
    throw new CostLedgerError(`unknown provider ${record.provider}`);
  }
  if (!(COST_SOURCES as readonly string[]).includes(record.costSource)) {
    throw new CostLedgerError(`unknown cost source ${record.costSource}`);
  }
  if (!(CALL_OUTCOMES as readonly string[]).includes(record.outcome)) {
    throw new CostLedgerError(`unknown outcome ${record.outcome}`);
  }
  if ((record.costUsd === null) !== (record.costSource === "unknown")) {
    throw new CostLedgerError("a cost of null requires source unknown, and source unknown requires a cost of null");
  }
  if (record.costUsd !== null) validateMoney(record.costUsd, "costUsd");
  validateCount(record.inputTokens, "inputTokens");
  validateCount(record.outputTokens, "outputTokens");
  validateCount(record.cacheReadTokens, "cacheReadTokens");
  validateCount(record.cacheWriteTokens, "cacheWriteTokens");
}

function bucketFrom(row: Row): CostBucket {
  return {
    calls: num(row["calls"]),
    knownUsd: num(row["known_usd"]),
    unknownCalls: num(row["unknown_calls"]),
    chargedUsd: num(row["charged_usd"]),
  };
}

const BUCKET_SELECT = `
  COUNT(*) AS calls,
  COALESCE(SUM(cost_usd), 0) AS known_usd,
  COALESCE(SUM(CASE WHEN cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_calls,
  COALESCE(SUM(charged_usd), 0) AS charged_usd`;

export class CostLedger {
  readonly #db: DatabaseSync;
  readonly #limitUsd: number;
  readonly #now: () => number;

  private constructor(db: DatabaseSync, limitUsd: number, now: () => number) {
    this.#db = db;
    this.#limitUsd = limitUsd;
    this.#now = now;
  }

  /** Opens (creating if needed) the ledger file. Use ":memory:" for a throwaway ledger. */
  static open(path: string, options: CostLedgerOptions): CostLedger {
    validateMoney(options.limitUsd, "limitUsd");
    const readOnly = options.readOnly === true;
    if (path !== ":memory:" && !readOnly) mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, readOnly });
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`);
      if (!readOnly) {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = FULL");
        db.exec(SCHEMA);
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return new CostLedger(db, options.limitUsd, options.now ?? Date.now);
  }

  close(): void {
    this.#db.close();
  }

  /** Records spend from before this ledger existed. It counts as spent. */
  recordOpening(openingId: string, amountUsd: number, note: string): void {
    if (openingId.trim() === "") throw new CostLedgerError("openingId must not be empty");
    validateMoney(amountUsd, "amountUsd");
    this.#transaction(() => {
      this.#run(
        `INSERT INTO cost_entries (entry_type, call_id, cost_usd, cost_source, charged_usd, recorded_at, note)
         VALUES ('opening', ?, ?, 'opening', ?, ?, ?)`,
        `opening:${openingId}`,
        amountUsd,
        amountUsd,
        this.#iso(),
        note,
      );
    });
  }

  /** Sets aside `worstCaseUsd` for a call about to be made. Throws CostLimitExceededError over the limit. */
  reserve(callId: string, worstCaseUsd: number): void {
    if (callId.trim() === "") throw new CostLedgerError("callId must not be empty");
    if (!Number.isFinite(worstCaseUsd) || worstCaseUsd <= 0) {
      throw new CostLedgerError("a reservation must be a finite amount greater than 0");
    }
    this.#transaction(() => {
      const existing = this.#get("SELECT state FROM cost_reservations WHERE call_id = ?", callId);
      const spentEntry = this.#get("SELECT 1 AS found FROM cost_entries WHERE call_id = ?", callId);
      if (existing !== undefined || spentEntry !== undefined) {
        throw new CostLedgerError(`call ${callId} already has a reservation or a cost entry`);
      }
      const spent = this.#spent();
      const reserved = this.#reserved();
      if (spent + reserved + worstCaseUsd > this.#limitUsd + 1e-9) {
        throw new CostLimitExceededError(
          `Reserving ${worstCaseUsd} USD would pass the limit of ${this.#limitUsd} USD ` +
            `(spent ${spent}, reserved ${reserved}).`,
          spent,
          reserved,
          worstCaseUsd,
          this.#limitUsd,
        );
      }
      this.#run(
        "INSERT INTO cost_reservations (call_id, amount_usd, state, reserved_at) VALUES (?, ?, 'open', ?)",
        callId,
        worstCaseUsd,
        this.#iso(),
      );
    });
  }

  /** Gives back the reservation of a call that was never made. */
  release(callId: string): void {
    this.#transaction(() => {
      const changed = this.#run(
        "UPDATE cost_reservations SET state = 'released', closed_at = ? WHERE call_id = ? AND state = 'open'",
        this.#iso(),
        callId,
      );
      if (changed === 0) throw new CostLedgerError(`call ${callId} has no open reservation to release`);
    });
  }

  /**
   * Closes the reservation of `record.callId` and appends the entry. A known cost is charged as reported
   * (even when it is above the reservation); an unknown cost is charged at the full reservation. Returns by how much
   * the charge went above the reservation (0 when it did not): that overshoot is real spend the reservation did not cover.
   */
  settle(record: CostRecord): number {
    validateRecord(record);
    return this.#transaction(() => {
      const reservation = this.#get(
        "SELECT amount_usd FROM cost_reservations WHERE call_id = ? AND state = 'open'",
        record.callId,
      );
      if (reservation === undefined) {
        throw new CostLedgerError(`call ${record.callId} has no open reservation; reserve before spending`);
      }
      const charged = record.costUsd ?? num(reservation["amount_usd"]);
      this.#run(
        `INSERT INTO cost_entries (entry_type, call_id, agent, item, provider, configured_model, served_models,
           session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_source,
           charged_usd, started_at, finished_at, outcome, recorded_at)
         VALUES ('call', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.callId,
        record.agent,
        record.item,
        record.provider,
        record.configuredModel,
        JSON.stringify(record.servedModels),
        record.sessionId,
        record.inputTokens,
        record.outputTokens,
        record.cacheReadTokens,
        record.cacheWriteTokens,
        record.costUsd,
        record.costSource,
        charged,
        record.startedAt,
        record.finishedAt,
        record.outcome,
        this.#iso(),
      );
      this.#run(
        "UPDATE cost_reservations SET state = 'settled', closed_at = ? WHERE call_id = ?",
        this.#iso(),
        record.callId,
      );
      return Math.max(0, charged - num(reservation["amount_usd"]));
    });
  }

  /** Spent so far (opening + known costs + full reservations of unknown calls). Reservations not included. */
  spentUsd(): number {
    return this.#spent();
  }

  /** Money still reserved for calls in flight. */
  reservedUsd(): number {
    return this.#reserved();
  }

  summary(): CostSummary {
    const spent = this.#spent();
    const reserved = this.#reserved();
    const opening = num(this.#get("SELECT COALESCE(SUM(charged_usd), 0) AS v FROM cost_entries WHERE entry_type = 'opening'")?.["v"]);
    const calls = bucketFrom(
      this.#get(`SELECT ${BUCKET_SELECT} FROM cost_entries WHERE entry_type = 'call'`) ?? {},
    );
    const unknownCharged = num(
      this.#get("SELECT COALESCE(SUM(charged_usd), 0) AS v FROM cost_entries WHERE cost_source = 'unknown'")?.["v"],
    );
    return {
      limitUsd: this.#limitUsd,
      openingUsd: opening,
      totalKnownUsd: calls.knownUsd,
      unknownCount: calls.unknownCalls,
      unknownChargedUsd: unknownCharged,
      spentUsd: spent,
      reservedUsd: reserved,
      remainingUsd: this.#limitUsd - spent - reserved,
      ...this.#overshoot(),
      byAgent: this.#group("agent"),
      byItem: this.#group("item"),
    };
  }

  // ---- plumbing ----

  #group(column: "agent" | "item"): Record<string, CostBucket> {
    const rows = this.#all(
      `SELECT ${column} AS name, ${BUCKET_SELECT} FROM cost_entries WHERE entry_type = 'call' GROUP BY ${column} ORDER BY ${column}`,
    );
    const result: Record<string, CostBucket> = {};
    for (const row of rows) result[String(row["name"])] = bucketFrom(row);
    return result;
  }

  /** Charges above their reservation, from the entries joined to the reservations they closed. */
  #overshoot(): { overshootCalls: number; overshootUsd: number } {
    const row = this.#get(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(e.charged_usd - r.amount_usd), 0) AS usd
       FROM cost_entries e JOIN cost_reservations r ON r.call_id = e.call_id
       WHERE e.charged_usd > r.amount_usd + 1e-9`,
    );
    return { overshootCalls: num(row?.["calls"]), overshootUsd: num(row?.["usd"]) };
  }

  #spent(): number {
    return num(this.#get("SELECT COALESCE(SUM(charged_usd), 0) AS v FROM cost_entries")?.["v"]);
  }

  #reserved(): number {
    return num(this.#get("SELECT COALESCE(SUM(amount_usd), 0) AS v FROM cost_reservations WHERE state = 'open'")?.["v"]);
  }

  #iso(): string {
    return new Date(this.#now()).toISOString();
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params) as Row | undefined;
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...params).changes);
  }

  #transaction<T>(body: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
