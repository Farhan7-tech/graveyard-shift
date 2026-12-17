import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { canonicalJson, workItemId } from "./ids.js";
import type { JsonValue } from "../json.js";

export type ItemStatus = "queued" | "running" | "completed" | "failed" | "parked";
export type AttemptStatus = "started" | "completed" | "unknown";
export type EffectStatus = "intended" | "confirmed";

/** Proof of holding a campaign lease; every ledger write must present one. */
export interface Fence {
  readonly campaignId: string;
  readonly token: number;
}

export interface Lease extends Fence {
  readonly owner: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

export interface WorkItem {
  readonly id: string;
  readonly seq: number;
  readonly campaignId: string;
  readonly key: string;
  readonly payload: JsonValue;
  readonly status: ItemStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StepAttempt {
  readonly itemId: string;
  readonly step: string;
  readonly attempt: number;
  readonly status: AttemptStatus;
  readonly pid: number | undefined;
  readonly childPid: number | undefined;
  readonly startedAt: string;
  readonly endedAt: string | undefined;
  readonly evidencePath: string | undefined;
  readonly outputHash: string | undefined;
}

export interface StoredCheckpoint {
  readonly seq: number;
  readonly threadId: string;
  readonly checkpointId: string;
  readonly body: string;
}

export interface Effect {
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly status: EffectStatus;
  readonly reference: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LedgerOptions {
  /** Clock override in epoch milliseconds, for tests. */
  readonly now?: () => number;
  /** Open an existing database without writing (no schema changes, no WAL setup). */
  readonly readOnly?: boolean;
  /** SQLite busy timeout in milliseconds. */
  readonly busyTimeoutMs?: number;
}

/** A write was attempted with a fencing token that is no longer the current one. */
export class StaleLeaseError extends Error {
  override readonly name = "StaleLeaseError";
  constructor(
    readonly campaignId: string,
    readonly presentedToken: number,
  ) {
    super(`Stale lease for campaign ${campaignId}: fencing token ${presentedToken} is no longer current.`);
  }
}

/** The same key was enqueued again with a different payload. */
export class PayloadConflictError extends Error {
  override readonly name = "PayloadConflictError";
  constructor(
    readonly campaignId: string,
    readonly key: string,
  ) {
    super(`Work item ${key} of campaign ${campaignId} already exists with a different payload.`);
  }
}

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  meta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_items (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  key TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','parked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (campaign_id, key)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS checkpoints_thread ON checkpoints(thread_id, seq);
CREATE TABLE IF NOT EXISTS step_attempts (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  step TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started','completed','unknown')),
  pid INTEGER,
  child_pid INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  evidence_path TEXT,
  output_hash TEXT,
  PRIMARY KEY (item_id, step, attempt)
);
CREATE TABLE IF NOT EXISTS effects (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('intended','confirmed')),
  reference TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leases (
  campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id),
  owner TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

const SCHEMA_VERSION = 1;

/** Text of a stored scalar. Blobs and other objects are never stringified. */
function scalarText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return value.toString();
  }
  throw new TypeError(`Expected a text or numeric column value, got ${value === null ? "null" : typeof value}.`);
}

function text(row: Row, column: string): string {
  return scalarText(row[column]);
}

function optionalText(row: Row, column: string): string | undefined {
  const value = row[column];
  return value === null || value === undefined ? undefined : scalarText(value);
}

function optionalNumber(row: Row, column: string): number | undefined {
  const value = row[column];
  return value === null || value === undefined ? undefined : Number(value);
}

function toItem(row: Row): WorkItem {
  return {
    id: text(row, "id"),
    seq: Number(row.seq),
    campaignId: text(row, "campaign_id"),
    key: text(row, "key"),
    payload: JSON.parse(text(row, "payload")) as JsonValue,
    status: text(row, "status") as ItemStatus,
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toAttempt(row: Row): StepAttempt {
  return {
    itemId: text(row, "item_id"),
    step: text(row, "step"),
    attempt: Number(row.attempt),
    status: text(row, "status") as AttemptStatus,
    pid: optionalNumber(row, "pid"),
    childPid: optionalNumber(row, "child_pid"),
    startedAt: text(row, "started_at"),
    endedAt: optionalText(row, "ended_at"),
    evidencePath: optionalText(row, "evidence_path"),
    outputHash: optionalText(row, "output_hash"),
  };
}

function toEffect(row: Row): Effect {
  return {
    idempotencyKey: text(row, "idempotency_key"),
    kind: text(row, "kind"),
    status: text(row, "status") as EffectStatus,
    reference: optionalText(row, "reference"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

/**
 * The durable ledger: campaigns, work items, Omega checkpoints, step attempts, external
 * effects and leases in one SQLite file (WAL, synchronous=FULL). Every write that changes
 * campaign state takes a {@link Fence}; a stale owner's write is rejected.
 */
export class Ledger {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  private constructor(db: DatabaseSync, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  static open(path: string, options: LedgerOptions = {}): Ledger {
    const readOnly = options.readOnly === true;
    if (!readOnly) {
      mkdirSync(dirname(path), { recursive: true });
    }
    const db = new DatabaseSync(path, {
      readOnly,
      enableForeignKeyConstraints: true,
    });
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`);
      db.exec("PRAGMA foreign_keys = ON");
      if (!readOnly) {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = FULL");
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    } catch (error) {
      // Setup failed after the file was opened: do not leave the connection (and its file lock) behind.
      db.close();
      throw error;
    }
    return new Ledger(db, options.now ?? Date.now);
  }

  close(): void {
    this.#db.close();
  }

  /** Current pragma values, for evidence and tests. */
  pragmas(): { journalMode: string; synchronous: number; foreignKeys: number } {
    const journal = this.#get("PRAGMA journal_mode");
    const sync = this.#get("PRAGMA synchronous");
    const fk = this.#get("PRAGMA foreign_keys");
    return {
      journalMode: String(journal?.journal_mode),
      synchronous: Number(sync?.synchronous),
      foreignKeys: Number(fk?.foreign_keys),
    };
  }

  // ---- plumbing ----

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
      if (this.#db.isTransaction) {
        this.#db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  /** Runs `body` in a write transaction after checking that `fence` is still the current lease token. */
  #fenced<T>(fence: Fence, body: () => T): T {
    return this.#transaction(() => {
      const row = this.#get("SELECT fencing_token FROM leases WHERE campaign_id = ?", fence.campaignId);
      if (row === undefined || Number(row.fencing_token) !== fence.token) {
        throw new StaleLeaseError(fence.campaignId, fence.token);
      }
      return body();
    });
  }

  // ---- campaigns and leases ----

  ensureCampaign(campaignId: string, meta: JsonValue = {}): void {
    this.#run(
      "INSERT OR IGNORE INTO campaigns (id, created_at, meta) VALUES (?, ?, ?)",
      campaignId,
      this.#iso(),
      canonicalJson(meta),
    );
  }

  /**
   * Takes the campaign lease with a new, higher fencing token. Succeeds when nobody holds it,
   * the previous lease expired, the caller already owns it, or `canTakeOver` says the recorded
   * owner is gone. Returns undefined when a live owner still holds it.
   */
  acquireLease(
    campaignId: string,
    owner: string,
    ttlMs: number,
    canTakeOver: (currentOwner: string) => boolean = () => false,
  ): Lease | undefined {
    return this.#transaction(() => {
      const now = this.#now();
      const row = this.#get(
        "SELECT owner, fencing_token, expires_at FROM leases WHERE campaign_id = ?",
        campaignId,
      );
      if (row === undefined) {
        this.#run(
          "INSERT INTO leases (campaign_id, owner, fencing_token, expires_at) VALUES (?, ?, 1, ?)",
          campaignId,
          owner,
          now + ttlMs,
        );
        return { campaignId, owner, token: 1, expiresAt: now + ttlMs };
      }
      const expired = Number(row.expires_at) <= now;
      if (!expired && text(row, "owner") !== owner && !canTakeOver(text(row, "owner"))) {
        return undefined;
      }
      const token = Number(row.fencing_token) + 1;
      this.#run(
        "UPDATE leases SET owner = ?, fencing_token = ?, expires_at = ? WHERE campaign_id = ?",
        owner,
        token,
        now + ttlMs,
        campaignId,
      );
      return { campaignId, owner, token, expiresAt: now + ttlMs };
    });
  }

  currentLease(campaignId: string): Lease | undefined {
    const row = this.#get("SELECT owner, fencing_token, expires_at FROM leases WHERE campaign_id = ?", campaignId);
    if (row === undefined) {
      return undefined;
    }
    return {
      campaignId,
      owner: text(row, "owner"),
      token: Number(row.fencing_token),
      expiresAt: Number(row.expires_at),
    };
  }

  renewLease(fence: Fence, ttlMs: number): Lease {
    return this.#fenced(fence, () => {
      const expiresAt = this.#now() + ttlMs;
      this.#run("UPDATE leases SET expires_at = ? WHERE campaign_id = ?", expiresAt, fence.campaignId);
      const row = this.#get("SELECT owner FROM leases WHERE campaign_id = ?", fence.campaignId);
      return { ...fence, owner: text(row ?? {}, "owner"), expiresAt };
    });
  }

  /** Marks the lease expired so the next run does not have to wait for it. */
  releaseLease(fence: Fence): void {
    this.#fenced(fence, () => {
      this.#run("UPDATE leases SET expires_at = 0 WHERE campaign_id = ?", fence.campaignId);
    });
  }

  // ---- work items ----

  /** Idempotent: an existing key returns the existing item; a different payload for it is an error. */
  enqueue(fence: Fence, key: string, payload: JsonValue): { item: WorkItem; created: boolean } {
    const id = workItemId(fence.campaignId, key);
    const encoded = canonicalJson(payload);
    return this.#fenced(fence, () => {
      const now = this.#iso();
      const inserted = this.#run(
        `INSERT OR IGNORE INTO work_items (id, campaign_id, key, payload, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
        id,
        fence.campaignId,
        key,
        encoded,
        now,
        now,
      );
      const row = this.#get("SELECT * FROM work_items WHERE id = ?", id);
      if (row === undefined) {
        throw new Error(`Work item ${id} vanished after enqueue.`);
      }
      if (inserted === 0 && canonicalJson(JSON.parse(text(row, "payload"))) !== encoded) {
        throw new PayloadConflictError(fence.campaignId, key);
      }
      return { item: toItem(row), created: inserted === 1 };
    });
  }

  getItem(itemId: string): WorkItem | undefined {
    const row = this.#get("SELECT * FROM work_items WHERE id = ?", itemId);
    return row === undefined ? undefined : toItem(row);
  }

  /** Items of a campaign in stable (enqueue) order. */
  listItems(campaignId: string): WorkItem[] {
    return this.#all("SELECT * FROM work_items WHERE campaign_id = ? ORDER BY seq", campaignId).map(toItem);
  }

  setItemStatus(fence: Fence, itemId: string, status: ItemStatus): void {
    this.#fenced(fence, () => {
      this.#run("UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?", status, this.#iso(), itemId);
    });
  }

  // ---- checkpoints ----

  /** Saves a checkpoint body once; returns false when the checkpoint id was already stored. */
  saveCheckpoint(fence: Fence, threadId: string, checkpointId: string, body: string): boolean {
    return this.#fenced(
      fence,
      () =>
        this.#run(
          "INSERT OR IGNORE INTO checkpoints (thread_id, checkpoint_id, body, created_at) VALUES (?, ?, ?, ?)",
          threadId,
          checkpointId,
          body,
          this.#iso(),
        ) === 1,
    );
  }

  latestCheckpoint(threadId: string): StoredCheckpoint | undefined {
    const row = this.#get("SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY seq DESC LIMIT 1", threadId);
    if (row === undefined) {
      return undefined;
    }
    return {
      seq: Number(row.seq),
      threadId: text(row, "thread_id"),
      checkpointId: text(row, "checkpoint_id"),
      body: text(row, "body"),
    };
  }

  countCheckpoints(threadId: string): number {
    return Number(this.#get("SELECT COUNT(*) AS n FROM checkpoints WHERE thread_id = ?", threadId)?.n ?? 0);
  }

  // ---- step attempts ----

  /** Starts the next attempt number of a step (1, 2, ...) and returns it. */
  beginAttempt(fence: Fence, itemId: string, step: string, pid: number): number {
    return this.#fenced(fence, () => {
      const row = this.#get("SELECT MAX(attempt) AS last FROM step_attempts WHERE item_id = ? AND step = ?", itemId, step);
      const attempt = Number(row?.last ?? 0) + 1;
      this.#run(
        "INSERT INTO step_attempts (item_id, step, attempt, status, pid, started_at) VALUES (?, ?, ?, 'started', ?, ?)",
        itemId,
        step,
        attempt,
        pid,
        this.#iso(),
      );
      return attempt;
    });
  }

  setAttemptChildPid(fence: Fence, itemId: string, step: string, attempt: number, childPid: number): void {
    this.#fenced(fence, () => {
      this.#run(
        "UPDATE step_attempts SET child_pid = ? WHERE item_id = ? AND step = ? AND attempt = ?",
        childPid,
        itemId,
        step,
        attempt,
      );
    });
  }

  completeAttempt(
    fence: Fence,
    itemId: string,
    step: string,
    attempt: number,
    result: { evidencePath: string; outputHash: string },
  ): void {
    this.#fenced(fence, () => {
      this.#run(
        `UPDATE step_attempts SET status = 'completed', ended_at = ?, evidence_path = ?, output_hash = ?
         WHERE item_id = ? AND step = ? AND attempt = ?`,
        this.#iso(),
        result.evidencePath,
        result.outputHash,
        itemId,
        step,
        attempt,
      );
    });
  }

  /** Marks one attempt whose body failed or was abandoned as "unknown": it has no complete result. */
  markAttemptUnknown(fence: Fence, itemId: string, step: string, attempt: number): void {
    this.#fenced(fence, () => {
      this.#run(
        "UPDATE step_attempts SET status = 'unknown', ended_at = ? WHERE item_id = ? AND step = ? AND attempt = ? AND status = 'started'",
        this.#iso(),
        itemId,
        step,
        attempt,
      );
    });
  }

  /**
   * Marks every attempt of the campaign still "started" as "unknown": its owner is gone, so the
   * outcome is not known. Returns the attempts that changed.
   */
  markStartedAttemptsUnknown(fence: Fence): StepAttempt[] {
    return this.#fenced(fence, () => {
      const rows = this.#all(
        `SELECT a.* FROM step_attempts a JOIN work_items w ON w.id = a.item_id
         WHERE w.campaign_id = ? AND a.status = 'started' ORDER BY w.seq, a.step, a.attempt`,
        fence.campaignId,
      );
      for (const row of rows) {
        this.#run(
          "UPDATE step_attempts SET status = 'unknown', ended_at = ? WHERE item_id = ? AND step = ? AND attempt = ?",
          this.#iso(),
          text(row, "item_id"),
          text(row, "step"),
          Number(row.attempt),
        );
      }
      return rows.map((row) => ({ ...toAttempt(row), status: "unknown" as const }));
    });
  }

  /** Attempts of an item (optionally one step) in attempt order. */
  listAttempts(itemId: string, step?: string): StepAttempt[] {
    const rows =
      step === undefined
        ? this.#all("SELECT * FROM step_attempts WHERE item_id = ? ORDER BY step, attempt", itemId)
        : this.#all("SELECT * FROM step_attempts WHERE item_id = ? AND step = ? ORDER BY attempt", itemId, step);
    return rows.map(toAttempt);
  }

  latestCompletedAttempt(itemId: string, step: string): StepAttempt | undefined {
    const row = this.#get(
      "SELECT * FROM step_attempts WHERE item_id = ? AND step = ? AND status = 'completed' ORDER BY attempt DESC LIMIT 1",
      itemId,
      step,
    );
    return row === undefined ? undefined : toAttempt(row);
  }

  // ---- effects ----

  /** Records an effect as intended before acting; an existing record keeps its status. */
  recordEffectIntended(fence: Fence, idempotencyKey: string, kind: string): Effect {
    return this.#fenced(fence, () => {
      const now = this.#iso();
      this.#run(
        "INSERT OR IGNORE INTO effects (idempotency_key, kind, status, created_at, updated_at) VALUES (?, ?, 'intended', ?, ?)",
        idempotencyKey,
        kind,
        now,
        now,
      );
      const row = this.#get("SELECT * FROM effects WHERE idempotency_key = ?", idempotencyKey);
      if (row === undefined) {
        throw new Error(`Effect ${idempotencyKey} vanished after insert.`);
      }
      return toEffect(row);
    });
  }

  confirmEffect(fence: Fence, idempotencyKey: string, reference: string): void {
    this.#fenced(fence, () => {
      const changed = this.#run(
        "UPDATE effects SET status = 'confirmed', reference = ?, updated_at = ? WHERE idempotency_key = ?",
        reference,
        this.#iso(),
        idempotencyKey,
      );
      if (changed === 0) {
        throw new Error(`Cannot confirm unknown effect ${idempotencyKey}.`);
      }
    });
  }

  getEffect(idempotencyKey: string): Effect | undefined {
    const row = this.#get("SELECT * FROM effects WHERE idempotency_key = ?", idempotencyKey);
    return row === undefined ? undefined : toEffect(row);
  }

  listEffects(): Effect[] {
    return this.#all("SELECT * FROM effects ORDER BY created_at, idempotency_key").map(toEffect);
  }

  // ---- reporting ----

  campaignIds(): string[] {
    return this.#all("SELECT id FROM campaigns ORDER BY created_at, id").map((row) => text(row, "id"));
  }

  itemStatusCounts(campaignId: string): Record<ItemStatus, number> {
    const counts: Record<ItemStatus, number> = { queued: 0, running: 0, completed: 0, failed: 0, parked: 0 };
    for (const row of this.#all(
      "SELECT status, COUNT(*) AS n FROM work_items WHERE campaign_id = ? GROUP BY status",
      campaignId,
    )) {
      counts[text(row, "status") as ItemStatus] = Number(row.n);
    }
    return counts;
  }
}
