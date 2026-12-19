/**
 * The outcomes store: what the crew learned and decided, in its own tables of the ledger's SQLite file.
 *
 *  - per mutation key: open, killed (item, test, commit), suspected_equivalent (an opinion of the Triager),
 *    unresolved;
 *  - per work item: one disposition, the reasons, rounds, seconds per stage and the cost per agent;
 *  - the accepted tests of the campaign, in order, so the next test of a class builds on the previous commit;
 *  - the stored responses of model calls (the "never pay twice" ledger of src/agents/durable-provider.ts);
 *  - one row per settled call with its charged cost, for the report.
 *
 * Every write presents the campaign's fencing token once it is bound, like the ledger does.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ModelResponse } from "@future-agi/omega-core";
import { compareCodeUnits } from "../compare.js";
import type { CostRecord, MutationRef } from "../contracts.js";
import type { ModelCallStore, StoredModelCall } from "../agents/durable-provider.js";
import { StaleLeaseError, type Fence } from "../store/ledger.js";

export const ITEM_DISPOSITIONS = [
  "accepted",
  "held_unsupported",
  "suspected_bug",
  "uncertain",
  "deferred",
  "rejected",
  "already_killed",
  "infrastructure_error",
  /** An agent itself failed (invalid output twice, provider error); not a finding about the cluster. */
  "agent_failure",
] as const;
export type ItemDisposition = (typeof ITEM_DISPOSITIONS)[number];

export const MUTATION_STATES = ["open", "killed", "suspected_equivalent", "unresolved"] as const;
export type MutationState = (typeof MUTATION_STATES)[number];

export interface MutationRecord {
  readonly key: string;
  readonly clusterId: string;
  readonly className: string;
  readonly method: string;
  readonly line: number;
  readonly mutator: string;
  readonly state: MutationState;
  /** Work item that killed it. */
  readonly itemId: string | null;
  readonly test: string | null;
  readonly commit: string | null;
  /** Why a mutation is suspected equivalent: always an opinion of the Triager, never a finding. */
  readonly opinion: string | null;
}

export interface AgentCosts {
  readonly calls: number;
  readonly knownUsd: number;
  readonly unknownCalls: number;
  /** Known costs plus the full reservation of each unknown call: what counts against the budget. */
  readonly chargedUsd: number;
}

export interface ItemRecord {
  readonly itemId: string;
  readonly clusterId: string;
  readonly className: string;
  readonly disposition: ItemDisposition;
  readonly reasons: readonly string[];
  readonly rounds: number;
  readonly commit: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string;
  /** Wall-clock seconds from the first started step to the disposition. */
  readonly seconds: number;
  readonly stageSeconds: Readonly<Record<string, number>>;
  readonly costs: Readonly<Record<string, AgentCosts>>;
}

export interface AcceptedTest {
  readonly itemId: string;
  readonly className: string;
  readonly commit: string;
  readonly testPath: string;
  readonly contentSha256: string;
  readonly seq: number;
}

/** New test methods of one accepted item that kill no newly killed mutation. */
export interface NonKillingRecord {
  readonly itemId: string;
  readonly tests: readonly string[];
}

export interface CostRow {
  readonly callId: string;
  readonly itemId: string;
  readonly agent: string;
  readonly costUsd: number | null;
  readonly chargedUsd: number;
}

type Row = Record<string, unknown>;

const ITEMS_TABLE = `CREATE TABLE IF NOT EXISTS gs_items (
  item_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  class_name TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN
    ('accepted','held_unsupported','suspected_bug','uncertain','deferred','rejected','already_killed','infrastructure_error','agent_failure')),
  reasons TEXT NOT NULL,
  rounds INTEGER NOT NULL,
  commit_id TEXT,
  started_at TEXT,
  finished_at TEXT NOT NULL,
  seconds REAL NOT NULL,
  costs TEXT NOT NULL
)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS gs_mutations (
  campaign_id TEXT NOT NULL,
  key TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  class_name TEXT NOT NULL,
  method TEXT NOT NULL,
  line INTEGER NOT NULL,
  mutator TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','killed','suspected_equivalent','unresolved')),
  item_id TEXT,
  test TEXT,
  commit_id TEXT,
  opinion TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, key)
);
${ITEMS_TABLE};
CREATE TABLE IF NOT EXISTS gs_stage_seconds (
  item_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  seconds REAL NOT NULL,
  PRIMARY KEY (item_id, stage)
);
CREATE TABLE IF NOT EXISTS gs_accepted_tests (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  class_name TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  test_path TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  UNIQUE (campaign_id, item_id)
);
CREATE TABLE IF NOT EXISTS gs_non_killing_tests (
  campaign_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  tests TEXT NOT NULL,
  PRIMARY KEY (campaign_id, item_id)
);
CREATE TABLE IF NOT EXISTS gs_model_calls (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_key TEXT NOT NULL,
  call_id TEXT,
  agent TEXT NOT NULL,
  item_id TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started','completed','failed','unknown')),
  response TEXT,
  cost_record TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS gs_model_calls_key ON gs_model_calls(request_key, status);
CREATE TABLE IF NOT EXISTS gs_reservations (
  call_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','settled','released'))
);
CREATE TABLE IF NOT EXISTS gs_costs (
  call_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  cost_usd REAL,
  charged_usd REAL NOT NULL
);
`;

/**
 * A state directory written before `agent_failure` existed has a CHECK constraint that refuses it. The table is
 * rebuilt once with the wider constraint; every row is kept as it is.
 */
function migrateItemDispositions(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gs_items'").get() as Row | undefined;
  const definition = row?.["sql"];
  if (typeof definition !== "string" || definition.includes("'agent_failure'")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("ALTER TABLE gs_items RENAME TO gs_items_before_agent_failure");
    db.exec(ITEMS_TABLE);
    db.exec("INSERT INTO gs_items SELECT * FROM gs_items_before_agent_failure");
    db.exec("DROP TABLE gs_items_before_agent_failure");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return value.toString();
  throw new TypeError(`Expected a text column value for ${column}.`);
}

function optionalText(row: Row, column: string): string | null {
  const value = row[column];
  return value === null || value === undefined ? null : text(row, column);
}

function toMutation(row: Row): MutationRecord {
  return {
    key: text(row, "key"),
    clusterId: text(row, "cluster_id"),
    className: text(row, "class_name"),
    method: text(row, "method"),
    line: Number(row["line"]),
    mutator: text(row, "mutator"),
    state: text(row, "state") as MutationState,
    itemId: optionalText(row, "item_id"),
    test: optionalText(row, "test"),
    commit: optionalText(row, "commit_id"),
    opinion: optionalText(row, "opinion"),
  };
}

function toItem(row: Row): ItemRecord {
  return {
    itemId: text(row, "item_id"),
    clusterId: text(row, "cluster_id"),
    className: text(row, "class_name"),
    disposition: text(row, "disposition") as ItemDisposition,
    reasons: JSON.parse(text(row, "reasons")) as string[],
    rounds: Number(row["rounds"]),
    commit: optionalText(row, "commit_id"),
    startedAt: optionalText(row, "started_at"),
    finishedAt: text(row, "finished_at"),
    seconds: Number(row["seconds"]),
    stageSeconds: {},
    costs: JSON.parse(text(row, "costs")) as Record<string, AgentCosts>,
  };
}

function toStoredCall(row: Row): StoredModelCall {
  const response = optionalText(row, "response");
  const cost = optionalText(row, "cost_record");
  return {
    rowId: Number(row["row_id"]),
    requestKey: text(row, "request_key"),
    agent: text(row, "agent"),
    item: text(row, "item_id"),
    model: text(row, "model"),
    callId: optionalText(row, "call_id"),
    status: text(row, "status") as StoredModelCall["status"],
    response: response === null ? null : (JSON.parse(response) as ModelResponse),
    cost: cost === null ? null : (JSON.parse(cost) as CostRecord),
  };
}

export class OutcomesStore implements ModelCallStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  #fence: Fence | undefined;
  #depth = 0;

  private constructor(db: DatabaseSync, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  /** Opens (creating the tables if needed) the outcomes tables inside the ledger's SQLite file. */
  static open(path: string, options: { readonly now?: () => number; readonly readOnly?: boolean } = {}): OutcomesStore {
    const readOnly = options.readOnly === true;
    if (!readOnly) mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path, { readOnly });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      if (!readOnly) {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = FULL");
        db.exec(SCHEMA);
        migrateItemDispositions(db);
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return new OutcomesStore(db, options.now ?? Date.now);
  }

  close(): void {
    this.#db.close();
  }

  /** From now on every write checks that `fence` is still the campaign's current lease token. */
  bindFence(fence: Fence): void {
    this.#fence = fence;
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

  /**
   * Runs several writes as one transaction: all of them stand or none does, so a crash cannot leave a half-recorded
   * item. The store's own write methods called inside it join the transaction.
   */
  transaction<T>(body: () => T): T {
    return this.#write(body);
  }

  #write<T>(body: () => T): T {
    if (this.#depth > 0) return body();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#depth += 1;
    try {
      const fence = this.#fence;
      if (fence !== undefined) {
        const row = this.#get("SELECT fencing_token FROM leases WHERE campaign_id = ?", fence.campaignId);
        if (row === undefined || Number(row["fencing_token"]) !== fence.token) {
          throw new StaleLeaseError(fence.campaignId, fence.token);
        }
      }
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#depth -= 1;
    }
  }

  // ---- mutations ----

  /** Registers the mutations of a cluster as open; existing rows keep their state. */
  registerMutations(campaignId: string, clusterId: string, mutations: readonly MutationRef[]): void {
    this.#write(() => {
      for (const m of mutations) {
        this.#run(
          `INSERT OR IGNORE INTO gs_mutations (campaign_id, key, cluster_id, class_name, method, line, mutator, state, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
          campaignId,
          m.key,
          clusterId,
          m.className,
          m.method,
          m.line,
          m.mutator,
          this.#iso(),
        );
      }
    });
  }

  mutation(campaignId: string, key: string): MutationRecord | undefined {
    const row = this.#get("SELECT * FROM gs_mutations WHERE campaign_id = ? AND key = ?", campaignId, key);
    return row === undefined ? undefined : toMutation(row);
  }

  mutations(campaignId: string): MutationRecord[] {
    return this.#all("SELECT * FROM gs_mutations WHERE campaign_id = ? ORDER BY cluster_id, line, key", campaignId).map(toMutation);
  }

  killedKeys(campaignId: string): Set<string> {
    return new Set(
      this.#all("SELECT key FROM gs_mutations WHERE campaign_id = ? AND state = 'killed'", campaignId).map((r) => text(r, "key")),
    );
  }

  /**
   * Records a kill. A mutation already killed keeps its first killer, so a kill is counted once. Returns whether this
   * call recorded it.
   */
  markKilled(campaignId: string, key: string, itemId: string, test: string, commit: string): boolean {
    return this.#write(
      () =>
        this.#run(
          `UPDATE gs_mutations SET state = 'killed', item_id = ?, test = ?, commit_id = ?, opinion = NULL, updated_at = ?
           WHERE campaign_id = ? AND key = ? AND state != 'killed'`,
          itemId,
          test,
          commit,
          this.#iso(),
          campaignId,
          key,
        ) === 1,
    );
  }

  /** Marks an open mutation as suspected equivalent, with the Triager's reason. A killed mutation is never touched. */
  markSuspectedEquivalent(campaignId: string, key: string, opinion: string): void {
    this.#write(() => {
      this.#run(
        `UPDATE gs_mutations SET state = 'suspected_equivalent', opinion = ?, updated_at = ?
         WHERE campaign_id = ? AND key = ? AND state IN ('open', 'unresolved', 'suspected_equivalent')`,
        `opinion of the Triager, not a finding: ${opinion}`,
        this.#iso(),
        campaignId,
        key,
      );
    });
  }

  markUnresolved(campaignId: string, key: string): void {
    this.#write(() => {
      this.#run(
        "UPDATE gs_mutations SET state = 'unresolved', updated_at = ? WHERE campaign_id = ? AND key = ? AND state = 'open'",
        this.#iso(),
        campaignId,
        key,
      );
    });
  }

  /** Clusters that still hold at least one open mutation. */
  openClusterCount(campaignId: string): number {
    return Number(
      this.#get(
        "SELECT COUNT(DISTINCT cluster_id) AS n FROM gs_mutations WHERE campaign_id = ? AND state = 'open'",
        campaignId,
      )?.["n"] ?? 0,
    );
  }

  // ---- items ----

  addStageSeconds(itemId: string, stage: string, seconds: number): void {
    this.#write(() => {
      this.#run(
        `INSERT INTO gs_stage_seconds (item_id, stage, seconds) VALUES (?, ?, ?)
         ON CONFLICT (item_id, stage) DO UPDATE SET seconds = seconds + excluded.seconds`,
        itemId,
        stage,
        seconds,
      );
    });
  }

  stageSeconds(itemId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.#all("SELECT stage, seconds FROM gs_stage_seconds WHERE item_id = ? ORDER BY stage", itemId)) {
      out[text(row, "stage")] = Number(row["seconds"]);
    }
    return out;
  }

  /** Stage seconds of every item of a campaign, summed per stage. */
  stageTotals(campaignId: string): Record<string, number> {
    const out: Record<string, number> = {};
    const rows = this.#all(
      `SELECT s.stage AS stage, SUM(s.seconds) AS seconds FROM gs_stage_seconds s
       JOIN gs_items i ON i.item_id = s.item_id WHERE i.campaign_id = ? GROUP BY s.stage ORDER BY s.stage`,
      campaignId,
    );
    for (const row of rows) out[text(row, "stage")] = Number(row["seconds"]);
    return out;
  }

  recordItem(campaignId: string, item: Omit<ItemRecord, "stageSeconds">): void {
    this.#write(() => {
      this.#run(
        `INSERT OR REPLACE INTO gs_items (item_id, campaign_id, cluster_id, class_name, disposition, reasons, rounds, commit_id,
           started_at, finished_at, seconds, costs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.itemId,
        campaignId,
        item.clusterId,
        item.className,
        item.disposition,
        JSON.stringify(item.reasons),
        item.rounds,
        item.commit,
        item.startedAt,
        item.finishedAt,
        item.seconds,
        JSON.stringify(item.costs),
      );
    });
  }

  item(itemId: string): ItemRecord | undefined {
    const row = this.#get("SELECT * FROM gs_items WHERE item_id = ?", itemId);
    return row === undefined ? undefined : { ...toItem(row), stageSeconds: this.stageSeconds(itemId) };
  }

  items(campaignId: string): ItemRecord[] {
    return this.#all("SELECT * FROM gs_items WHERE campaign_id = ? ORDER BY finished_at, item_id", campaignId).map((row) => ({
      ...toItem(row),
      stageSeconds: this.stageSeconds(text(row, "item_id")),
    }));
  }

  // ---- accepted tests ----

  addAcceptedTest(campaignId: string, test: Omit<AcceptedTest, "seq">): void {
    this.#write(() => {
      this.#run(
        `INSERT OR IGNORE INTO gs_accepted_tests (campaign_id, item_id, class_name, commit_id, test_path, content_sha256)
         VALUES (?, ?, ?, ?, ?, ?)`,
        campaignId,
        test.itemId,
        test.className,
        test.commit,
        test.testPath,
        test.contentSha256,
      );
    });
  }

  /** The newest accepted test of a class, leaving out the item itself (so a repeated step finds the same parent). */
  lastAcceptedForClass(campaignId: string, className: string, exceptItem: string): AcceptedTest | undefined {
    const row = this.#get(
      `SELECT * FROM gs_accepted_tests WHERE campaign_id = ? AND class_name = ? AND item_id != ? ORDER BY seq DESC LIMIT 1`,
      campaignId,
      className,
      exceptItem,
    );
    return row === undefined ? undefined : toAccepted(row);
  }

  acceptedTests(campaignId: string): AcceptedTest[] {
    return this.#all("SELECT * FROM gs_accepted_tests WHERE campaign_id = ? ORDER BY seq", campaignId).map(toAccepted);
  }

  /** Remembers the new test methods of an accepted item that killed nothing new. Repeating it changes nothing. */
  recordNonKillingTests(campaignId: string, itemId: string, tests: readonly string[]): void {
    this.#write(() => {
      this.#run("INSERT OR REPLACE INTO gs_non_killing_tests (campaign_id, item_id, tests) VALUES (?, ?, ?)", campaignId, itemId, JSON.stringify(tests));
    });
  }

  /** Items with at least one such method. A state file from before the table existed has none. */
  nonKillingTests(campaignId: string): NonKillingRecord[] {
    const table = this.#get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gs_non_killing_tests'");
    if (table === undefined) return [];
    return this.#all("SELECT item_id, tests FROM gs_non_killing_tests WHERE campaign_id = ? ORDER BY item_id", campaignId)
      .map((row) => ({ itemId: text(row, "item_id"), tests: JSON.parse(text(row, "tests")) as string[] }))
      .filter((r) => r.tests.length > 0);
  }

  // ---- costs ----

  /** Records one settled call. Repeating a call id changes nothing. */
  recordCost(row: CostRow): void {
    this.#write(() => {
      this.#run(
        "INSERT OR IGNORE INTO gs_costs (call_id, item_id, agent, cost_usd, charged_usd) VALUES (?, ?, ?, ?, ?)",
        row.callId,
        row.itemId,
        row.agent,
        row.costUsd,
        row.chargedUsd,
      );
    });
  }

  addReservation(callId: string, itemId: string, agent: string, amountUsd: number): void {
    this.#write(() => {
      this.#run(
        "INSERT INTO gs_reservations (call_id, item_id, agent, amount_usd, state) VALUES (?, ?, ?, ?, 'open')",
        callId,
        itemId,
        agent,
        amountUsd,
      );
    });
  }

  reservation(callId: string): Reservation | undefined {
    const row = this.#get("SELECT * FROM gs_reservations WHERE call_id = ?", callId);
    return row === undefined ? undefined : toReservation(row);
  }

  closeReservation(callId: string, state: "settled" | "released"): void {
    this.#write(() => {
      this.#run("UPDATE gs_reservations SET state = ? WHERE call_id = ?", state, callId);
    });
  }

  openReservations(): Reservation[] {
    return this.#all("SELECT * FROM gs_reservations WHERE state = 'open' ORDER BY call_id").map(toReservation);
  }

  hasCost(callId: string): boolean {
    return this.#get("SELECT 1 AS found FROM gs_costs WHERE call_id = ?", callId) !== undefined;
  }

  costsOfItem(itemId: string): Record<string, AgentCosts> {
    return bucketRows(this.#all("SELECT * FROM gs_costs WHERE item_id = ? ORDER BY agent, call_id", itemId));
  }

  /** Every settled call of this state directory (one campaign per state directory), grouped by agent. */
  costsByAgent(): Record<string, AgentCosts> {
    return bucketRows(this.#all("SELECT * FROM gs_costs ORDER BY agent, call_id"));
  }

  // ---- model calls (ModelCallStore) ----

  completedFor(requestKey: string): StoredModelCall | undefined {
    const row = this.#get(
      "SELECT * FROM gs_model_calls WHERE request_key = ? AND status = 'completed' ORDER BY row_id DESC LIMIT 1",
      requestKey,
    );
    return row === undefined ? undefined : toStoredCall(row);
  }

  startedFor(requestKey: string): StoredModelCall[] {
    return this.#all("SELECT * FROM gs_model_calls WHERE request_key = ? AND status = 'started' ORDER BY row_id", requestKey).map(
      toStoredCall,
    );
  }

  allStarted(): StoredModelCall[] {
    return this.#all("SELECT * FROM gs_model_calls WHERE status = 'started' ORDER BY row_id").map(toStoredCall);
  }

  allCompleted(): StoredModelCall[] {
    return this.#all("SELECT * FROM gs_model_calls WHERE status IN ('completed', 'failed') ORDER BY row_id").map(toStoredCall);
  }

  begin(requestKey: string, meta: { readonly agent: string; readonly item: string; readonly model: string }): number {
    return this.#write(() => {
      this.#run(
        "INSERT INTO gs_model_calls (request_key, agent, item_id, model, status, started_at) VALUES (?, ?, ?, ?, 'started', ?)",
        requestKey,
        meta.agent,
        meta.item,
        meta.model,
        this.#iso(),
      );
      return Number(this.#get("SELECT last_insert_rowid() AS id")?.["id"]);
    });
  }

  attachCall(rowId: number, callId: string): void {
    this.#write(() => {
      this.#run("UPDATE gs_model_calls SET call_id = ? WHERE row_id = ?", callId, rowId);
    });
  }

  /** Stores the response and its cost record in one transaction. */
  complete(rowId: number, response: ModelResponse, cost: CostRecord | null): void {
    this.#write(() => {
      this.#run(
        "UPDATE gs_model_calls SET status = 'completed', response = ?, cost_record = ?, finished_at = ? WHERE row_id = ?",
        JSON.stringify(response),
        cost === null ? null : JSON.stringify(cost),
        this.#iso(),
        rowId,
      );
    });
  }

  fail(rowId: number, cost: CostRecord | null): void {
    this.#write(() => {
      this.#run(
        "UPDATE gs_model_calls SET status = 'failed', cost_record = ?, finished_at = ? WHERE row_id = ?",
        cost === null ? null : JSON.stringify(cost),
        this.#iso(),
        rowId,
      );
    });
  }

  markUnknown(rowId: number): void {
    this.#write(() => {
      this.#run(
        "UPDATE gs_model_calls SET status = 'unknown', finished_at = ? WHERE row_id = ? AND status = 'started'",
        this.#iso(),
        rowId,
      );
    });
  }

  /** Models that served the stored calls of one agent for one item, from the stored responses. */
  servedModels(itemId: string, agent: string): string[] {
    const served = new Set<string>();
    for (const row of this.#all(
      "SELECT response FROM gs_model_calls WHERE item_id = ? AND agent = ? AND status = 'completed' ORDER BY row_id",
      itemId,
      agent,
    )) {
      const response = JSON.parse(text(row, "response")) as ModelResponse;
      const list = response.metadata?.["servedModels"];
      if (Array.isArray(list)) for (const m of list) if (typeof m === "string") served.add(m);
    }
    return [...served].sort(compareCodeUnits);
  }

  /** The cost records of completed or failed calls of one item. */
  callCosts(itemId: string): CostRecord[] {
    return this.#all(
      "SELECT cost_record FROM gs_model_calls WHERE item_id = ? AND cost_record IS NOT NULL ORDER BY row_id",
      itemId,
    ).map((r) => JSON.parse(text(r, "cost_record")) as CostRecord);
  }
}

export interface Reservation {
  readonly callId: string;
  readonly itemId: string;
  readonly agent: string;
  readonly amountUsd: number;
  readonly state: "open" | "settled" | "released";
}

function toReservation(row: Row): Reservation {
  return {
    callId: text(row, "call_id"),
    itemId: text(row, "item_id"),
    agent: text(row, "agent"),
    amountUsd: Number(row["amount_usd"]),
    state: text(row, "state") as Reservation["state"],
  };
}

function toAccepted(row: Row): AcceptedTest {
  return {
    itemId: text(row, "item_id"),
    className: text(row, "class_name"),
    commit: text(row, "commit_id"),
    testPath: text(row, "test_path"),
    contentSha256: text(row, "content_sha256"),
    seq: Number(row["seq"]),
  };
}

function bucketRows(rows: readonly Row[]): Record<string, AgentCosts> {
  const out: Record<string, { calls: number; knownUsd: number; unknownCalls: number; chargedUsd: number }> = {};
  for (const row of rows) {
    const agent = text(row, "agent");
    const bucket = out[agent] ?? { calls: 0, knownUsd: 0, unknownCalls: 0, chargedUsd: 0 };
    const cost = row["cost_usd"];
    bucket.calls += 1;
    if (cost === null || cost === undefined) bucket.unknownCalls += 1;
    else bucket.knownUsd += Number(cost);
    bucket.chargedUsd += Number(row["charged_usd"]);
    out[agent] = bucket;
  }
  return out;
}
