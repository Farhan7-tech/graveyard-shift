/**
 * `crew status`: where a campaign stands, read from its state directory without starting any work or changing any file.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { CostLedger } from "../cost/ledger.js";
import { isRecord } from "../json.js";
import { LOG_FILE, LEDGER_FILE } from "../workflow/coordinator.js";
import { Ledger, type ItemStatus } from "../store/ledger.js";
import { COST_FILE } from "./crew.js";
import { readCrewConfig } from "./crew-config.js";
import { OutcomesStore } from "./outcomes.js";

export interface StatusBudget {
  readonly limitUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
  readonly reservedUsd: number;
  readonly overshootUsd: number;
  readonly unknownCalls: number;
}

export interface CampaignStatus {
  readonly campaign: string;
  readonly startedAt: string | null;
  readonly elapsedSeconds: number | null;
  /** True while a live lease is held: the campaign is being worked on now. */
  readonly running: boolean;
  readonly items: {
    readonly total: number;
    /** Items with a recorded disposition. */
    readonly done: number;
    readonly byStatus: Readonly<Record<ItemStatus, number>>;
    readonly byDisposition: Readonly<Record<string, number>>;
  };
  readonly current: { readonly item: string; readonly step: string | null; readonly since: string | null } | null;
  readonly budget: StatusBudget | null;
  readonly lastEventAt: string | null;
  readonly openClusters: number;
}

const EDGE_BYTES = 64 * 1024;

interface LogEdges {
  readonly first: string | null;
  readonly last: string | null;
}

function tsOf(line: string): string | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) && typeof parsed["ts"] === "string" ? parsed["ts"] : null;
  } catch {
    return null;
  }
}

function readRange(fd: number, position: number, length: number): string {
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read).toString("utf8");
}

/** Time of the first and of the last complete record of the run log, reading only the two ends of the file. */
export function readLogEdges(path: string): LogEdges {
  if (!existsSync(path)) return { first: null, last: null };
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return { first: null, last: null };
    const head = readRange(fd, 0, Math.min(size, EDGE_BYTES)).split("\n");
    const start = Math.max(0, size - EDGE_BYTES);
    const tail = readRange(fd, start, size - start).split("\n");
    const complete = tail.slice(start > 0 ? 1 : 0).filter((l) => l.trim() !== "");
    // The last line may be torn (a killed writer): the newest line that is a record counts.
    const last = [...complete].reverse().map(tsOf).find((t) => t !== null) ?? null;
    return { first: head.map(tsOf).find((t) => t !== null) ?? null, last };
  } finally {
    closeSync(fd);
  }
}

function budgetOf(stateDir: string, limitUsd: number): StatusBudget | null {
  const path = join(stateDir, COST_FILE);
  if (!existsSync(path)) return null;
  const costs = CostLedger.open(path, { limitUsd, readOnly: true });
  try {
    const s = costs.summary();
    return {
      limitUsd: s.limitUsd,
      spentUsd: s.spentUsd,
      remainingUsd: s.remainingUsd,
      reservedUsd: s.reservedUsd,
      overshootUsd: s.overshootUsd,
      unknownCalls: s.unknownCount,
    };
  } finally {
    costs.close();
  }
}

function countBy<T>(rows: readonly T[], key: (row: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[key(row)] = (counts[key(row)] ?? 0) + 1;
  return counts;
}

/** Reads the status. `now` is the clock, for tests. Throws when the state directory holds no campaign. */
export function readCampaignStatus(stateDir: string, now: () => Date = () => new Date()): CampaignStatus {
  const config = readCrewConfig(stateDir);
  if (config === undefined) throw new Error("The state directory holds no crew-config.json; run the crew first.");
  if (!existsSync(join(stateDir, LEDGER_FILE))) throw new Error("No ledger found in the state directory.");
  const ledger = Ledger.open(join(stateDir, LEDGER_FILE), { readOnly: true });
  const store = OutcomesStore.open(join(stateDir, LEDGER_FILE), { readOnly: true });
  try {
    const edges = readLogEdges(join(stateDir, LOG_FILE));
    const records = store.items(config.campaign);
    const items = ledger.listItems(config.campaign);
    const lease = ledger.currentLease(config.campaign);
    const running = lease !== undefined && lease.expiresAt > now().getTime();
    const startedAt = config.startedAt ?? edges.first;
    const until = running ? now().getTime() : Date.parse(edges.last ?? "");
    const elapsed = startedAt === null || !Number.isFinite(until) ? null : Math.max(0, Math.round((until - Date.parse(startedAt)) / 1000));
    const active = items.find((i) => i.status === "running");
    const attempts = active === undefined ? [] : ledger.listAttempts(active.id);
    const step = [...attempts].reverse().find((a) => a.status === "started") ?? attempts.at(-1);
    return {
      campaign: config.campaign,
      startedAt,
      elapsedSeconds: elapsed,
      running,
      items: {
        total: items.length,
        done: records.length,
        byStatus: ledger.itemStatusCounts(config.campaign),
        byDisposition: countBy(records, (r) => r.disposition),
      },
      current: active === undefined ? null : { item: active.key, step: step?.step ?? null, since: step?.startedAt ?? null },
      budget: budgetOf(stateDir, config.limitUsd),
      lastEventAt: edges.last,
      openClusters: store.openClusterCount(config.campaign),
    };
  } finally {
    store.close();
    ledger.close();
  }
}
