import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunner } from "@future-agi/omega-core";
import { isBudgetRefusal } from "../cost/ledger.js";
import { redactSecrets } from "../env.js";
import type { JsonValue } from "../json.js";
import { JsonlLog, readJsonl, type JsonlLogOptions } from "../log/jsonl.js";
import { Ledger, StaleLeaseError, type Fence, type WorkItem } from "../store/ledger.js";
import { DrillHold, type HoldAction, type HoldSpec } from "./hold.js";
import { buildItemWorkflow, createItemRunner } from "./item-workflow.js";
import type { ItemContext } from "./step-runner.js";

export interface CampaignItem {
  readonly key: string;
  readonly payload: JsonValue;
}

/** What the coordinator hands to the optional hooks of a campaign run. */
export interface CampaignEnv {
  readonly ledger: Ledger;
  readonly fence: Fence;
  readonly log: JsonlLog;
  readonly stateDir: string;
  readonly hold: DrillHold;
}

/** A different item workflow: its graph and how its runner is built for one item. */
export interface ItemRuntime {
  readonly workflow: AgentWorkflow;
  readonly createRunner: (ctx: ItemContext) => AgentWorkflowRunner | Promise<AgentWorkflowRunner>;
  /**
   * Asked before a saved checkpoint is resumed. A text answer says the saved work no longer fits the campaign (it was
   * made against a state other items have since changed) and that the runtime has already superseded what does not
   * fit: the item starts again from its first node instead, and reuses only the steps that still fit.
   */
  readonly restartIfStale?: (ctx: ItemContext) => Promise<string | undefined>;
  /**
   * Asked before an item whose saved checkpoint is terminal is finalized. A text answer says the item was re-opened on
   * purpose (its steps from some point on were superseded): it starts again from its first node instead.
   */
  readonly reopenFinished?: (ctx: ItemContext) => string | undefined;
}

export interface CoordinatorOptions {
  readonly campaignId: string;
  readonly items: readonly CampaignItem[];
  readonly stateDir: string;
  /** Recovery drill only. */
  readonly hold?: HoldSpec;
  /** Test seam: runs at the hold point instead of waiting forever (throw to simulate a crash). */
  readonly holdAction?: HoldAction;
  /** Replaces the built-in item workflow (select, verify, publish, report). */
  readonly runtime?: ItemRuntime;
  /** Builds the run log, for a log that also shows its records live. */
  readonly createLog?: (path: string, options: JsonlLogOptions) => JsonlLog;
  /**
   * Called once the lease is held and dead attempts are marked unknown, before items are enqueued. It may do
   * campaign-level work (itself durable) and returns more items to enqueue after `items`.
   */
  readonly prepare?: (env: CampaignEnv) => Promise<readonly CampaignItem[]>;
  /** Process only the items named by `items` and `prepare`, not every item the ledger holds for the campaign. */
  readonly onlyListed?: boolean;
  /** Asked before each item; a text answer stops the campaign (the item and the rest stay queued) and is logged. */
  readonly admit?: (item: WorkItem, env: CampaignEnv) => string | undefined;
  readonly leaseTtlMs?: number;
  /**
   * One more attempt, at the end of the pass, for each item that failed for a reason other than the budget; an item that
   * fails again is parked. Default true. A drill that simulates a dead process turns it off.
   */
  readonly retryFailed?: boolean;
  /** How long to wait for a live owner's lease before giving up. Defaults to the lease TTL plus one second. */
  readonly leaseWaitMs?: number;
  readonly runId?: string;
}

export type ItemOutcome = "completed" | "failed" | "parked" | "skipped" | "finalized";

export interface CampaignSummary {
  readonly runId: string;
  readonly outcomes: { key: string; item: string; outcome: ItemOutcome; error?: string }[];
}

export class LeaseHeldError extends Error {
  override readonly name = "LeaseHeldError";
}

const DEFAULT_LEASE_TTL_MS = 30_000;
export const LEDGER_FILE = "ledger.sqlite";
export const LOG_FILE = "run.jsonl";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Lease owners are "<host>:<pid>:<run id>". A same-host owner whose process is gone can be taken over at once. */
function isDeadLocalOwner(owner: string): boolean {
  const [host, pid] = owner.split(":");
  return host === hostname() && pid !== undefined && /^\d+$/.test(pid) && !isProcessAlive(Number(pid));
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** A checkpoint after which nothing is left to run. */
export function isTerminalCheckpoint(checkpoint: AgentWorkflowCheckpoint): boolean {
  return checkpoint.phase === "finished" || (checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.length === 0);
}

function errorText(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

/** Opens the run log and the ledger; the log is closed again if the ledger cannot be opened. */
function openLogAndLedger(
  stateDir: string,
  runId: string,
  campaignId: string,
  createLog: CoordinatorOptions["createLog"],
): { log: JsonlLog; ledger: Ledger } {
  const logOptions: JsonlLogOptions = { runId, campaign: campaignId };
  const log = createLog === undefined ? new JsonlLog(join(stateDir, LOG_FILE), logOptions) : createLog(join(stateDir, LOG_FILE), logOptions);
  try {
    return { log, ledger: Ledger.open(join(stateDir, LEDGER_FILE)) };
  } catch (error) {
    log.close();
    throw error;
  }
}

/** Takes the campaign lease, retrying until `waitMs` has passed while a live owner holds it. */
async function acquireLeaseWithWait(
  ledger: Ledger,
  campaignId: string,
  owner: string,
  ttl: number,
  waitMs: number,
): Promise<NonNullable<ReturnType<Ledger["acquireLease"]>>> {
  const deadline = Date.now() + waitMs;
  let lease = ledger.acquireLease(campaignId, owner, ttl, isDeadLocalOwner);
  while (lease === undefined) {
    if (Date.now() >= deadline) {
      const holder = ledger.currentLease(campaignId);
      throw new LeaseHeldError(`Campaign ${campaignId} is leased by a live owner (${holder?.owner ?? "unknown"}).`);
    }
    await sleep(200);
    lease = ledger.acquireLease(campaignId, owner, ttl, isDeadLocalOwner);
  }
  return lease;
}

interface Heartbeat {
  readonly timer: NodeJS.Timeout;
  /** True once a renewal found the lease taken by another owner. */
  readonly lost: () => boolean;
}

/** Renews the lease on a timer until the returned timer is cleared; a stale lease is remembered, not thrown. */
function startHeartbeat(ledger: Ledger, held: Fence, ttl: number): Heartbeat {
  let leaseLost = false;
  const timer = setInterval(() => {
    try {
      ledger.renewLease(held, ttl);
    } catch (error) {
      if (error instanceof StaleLeaseError) {
        leaseLost = true;
      }
    }
  }, Math.max(250, Math.floor(ttl / 3)));
  timer.unref();
  return { timer, lost: () => leaseLost };
}

function logDrillArmed(log: JsonlLog, hold: HoldSpec | undefined): void {
  const keySuffix = hold?.itemKey === undefined ? "" : `:${hold.itemKey}`;
  log.append("drill.armed", {
    hold: `${hold?.step}:${hold?.point}${keySuffix}`,
    warning: "recovery drill mode: the coordinator will stop and wait forever at this point",
  });
}

function logUnknownAttempts(ledger: Ledger, log: JsonlLog, held: Fence): void {
  for (const attempt of ledger.markStartedAttemptsUnknown(held)) {
    log.append(
      "attempt.unknown",
      { step: attempt.step, attempt: attempt.attempt, pid: attempt.pid ?? null, child_pid: attempt.childPid ?? null },
      attempt.itemId,
    );
  }
}

/** Enqueues the wanted items; returns the ids of all of them, new or already known. */
function enqueueItems(ledger: Ledger, log: JsonlLog, held: Fence, wanted: readonly CampaignItem[]): Set<string> {
  const listed = new Set<string>();
  for (const entry of wanted) {
    const { item, created } = ledger.enqueue(held, entry.key, entry.payload);
    listed.add(item.id);
    if (created) {
      log.append("item.enqueued", { key: item.key }, item.id);
    }
  }
  return listed;
}

/**
 * Processes every work item of a campaign, one at a time, in stable order, under the campaign
 * lease. Restarting with the same campaign continues where the last run stopped: completed
 * items are skipped, saved checkpoints are resumed, and any step attempt a dead run left
 * open is marked unknown and repeated by itself.
 */
export async function runCampaign(options: CoordinatorOptions): Promise<CampaignSummary> {
  const stateDir = resolve(options.stateDir);
  const runId = options.runId ?? `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const ttl = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const { log, ledger } = openLogAndLedger(stateDir, runId, options.campaignId, options.createLog);
  const hold = new DrillHold(options.hold, log, options.holdAction);
  const outcomes: CampaignSummary["outcomes"] = [];
  let heartbeat: Heartbeat | undefined;
  try {
    if (log.repairedTornTail) {
      log.append("log.torn_line_repaired", { note: "the previous run was killed while writing a log line" });
    }
    if (hold.armed) {
      logDrillArmed(log, options.hold);
    }
    ledger.ensureCampaign(options.campaignId);
    const lease = await acquireLeaseWithWait(ledger, options.campaignId, `${hostname()}:${process.pid}:${runId}`, ttl, options.leaseWaitMs ?? ttl + 1000);
    const held: Fence = { campaignId: lease.campaignId, token: lease.token };
    log.append("campaign.started", { pid: process.pid, fencing_token: held.token, lease_ttl_ms: ttl });
    heartbeat = startHeartbeat(ledger, held, ttl);
    logUnknownAttempts(ledger, log, held);

    const env: CampaignEnv = { ledger, fence: held, log, stateDir, hold };
    const extra = options.prepare === undefined ? [] : await options.prepare(env);
    const listed = enqueueItems(ledger, log, held, [...options.items, ...extra]);

    const runtime: ItemRuntime = options.runtime ?? defaultRuntime(join(stateDir, "empty-git-hooks"));
    const pass: PassContext = { options, env, runtime, outcomes, lost: heartbeat.lost };
    const queue = ledger.listItems(options.campaignId).filter((item) => options.onlyListed !== true || listed.has(item.id));
    const first = await runPass(pass, queue, "first");
    // The queue is used up: one more attempt for what failed (bounded), then those items are parked with their reason.
    if (!first.stopped && options.retryFailed !== false) await runPass(pass, first.retry, "retry");
    const counts = ledger.itemStatusCounts(options.campaignId);
    log.append("campaign.finished", { counts });
    ledger.releaseLease(held);
    return { runId, outcomes };
  } finally {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat.timer);
    }
    try {
      ledger.close();
    } finally {
      log.close();
    }
  }
}

interface PassContext {
  readonly options: CoordinatorOptions;
  readonly env: CampaignEnv;
  readonly runtime: ItemRuntime;
  readonly outcomes: CampaignSummary["outcomes"];
  readonly lost: () => boolean;
}

interface PassResult {
  /** Items to try once more: they failed for a reason other than the budget. */
  readonly retry: WorkItem[];
  /** True when admission stopped the campaign. */
  readonly stopped: boolean;
}

function isFinished(item: WorkItem): boolean {
  return item.status === "completed" || item.status === "parked";
}

function recordOutcome(outcomes: CampaignSummary["outcomes"], entry: CampaignSummary["outcomes"][number]): void {
  const at = outcomes.findIndex((o) => o.item === entry.item);
  if (at < 0) outcomes.push(entry);
  else outcomes[at] = entry;
}

/** A failure worth a second attempt: not a refusal for lack of budget (a raised limit resumes those). */
function isRetryable(outcome: { outcome: ItemOutcome; error?: string }): boolean {
  return outcome.outcome === "failed" && !isBudgetRefusal(outcome.error ?? "");
}

/** Parks an item that failed twice; its reason stays in the log and in the outcome. */
function parkFailed(ctx: ItemContext, reason: string): { outcome: ItemOutcome; error?: string } {
  ctx.ledger.setItemStatus(ctx.fence, ctx.item.id, "parked");
  ctx.log.append("item.parked", { key: ctx.item.key, reason: `failed twice: ${reason}` }, ctx.item.id);
  return { outcome: "parked", error: reason };
}

async function runPass(pass: PassContext, queue: readonly WorkItem[], which: "first" | "retry"): Promise<PassResult> {
  const { options, env, runtime, outcomes } = pass;
  const { ledger, fence, log, stateDir, hold } = env;
  const retry: WorkItem[] = [];
  for (const item of queue) {
    if (pass.lost()) throw new StaleLeaseError(options.campaignId, fence.token);
    const current = ledger.getItem(item.id) ?? item;
    const stopReason = isFinished(current) ? undefined : options.admit?.(current, env);
    if (stopReason !== undefined) {
      log.append("campaign.stopped", { reason: stopReason, next_item: item.key });
      return { retry, stopped: true };
    }
    const ctx: ItemContext = { ledger, fence, log, item, stateDir, hold };
    let outcome = await processItem(ctx, runtime);
    if (which === "retry" && isRetryable(outcome)) outcome = parkFailed(ctx, outcome.error ?? "the item failed");
    recordOutcome(outcomes, { key: item.key, item: item.id, ...outcome });
    if (which === "first" && isRetryable(outcome)) {
      log.append("item.retry_scheduled", { key: item.key, error: outcome.error ?? "" }, item.id);
      retry.push(item);
    }
  }
  return { retry, stopped: false };
}

function defaultRuntime(hooksDir: string): ItemRuntime {
  return { workflow: buildItemWorkflow(), createRunner: (ctx) => createItemRunner(ctx, { hooksDir }) };
}

async function processItem(ctx: ItemContext, runtime: ItemRuntime): Promise<{ outcome: ItemOutcome; error?: string }> {
  const { workflow } = runtime;
  const { ledger, fence, log } = ctx;
  const current: WorkItem = ledger.getItem(ctx.item.id) ?? ctx.item;
  if (current.status === "completed" || current.status === "parked") {
    log.append("item.skipped", { key: current.key, reason: current.status }, current.id);
    return { outcome: "skipped" };
  }
  const itemCtx: ItemContext = { ...ctx, item: current };
  const stored = ledger.latestCheckpoint(`${current.campaignId}:${current.id}`);
  let checkpoint = stored === undefined ? undefined : (JSON.parse(stored.body) as AgentWorkflowCheckpoint);

  if (checkpoint !== undefined && isTerminalCheckpoint(checkpoint)) {
    const reopen = runtime.reopenFinished?.(itemCtx);
    if (reopen === undefined) {
      ledger.setItemStatus(fence, current.id, "completed");
      log.append("item.finalized", { key: current.key, checkpoint_id: checkpoint.id, phase: checkpoint.phase }, current.id);
      return { outcome: "finalized" };
    }
    log.append("item.restarted", { key: current.key, reason: reopen, from_checkpoint: checkpoint.id }, current.id);
    checkpoint = undefined;
  }
  const restart = checkpoint === undefined ? undefined : await runtime.restartIfStale?.(itemCtx);
  if (restart !== undefined) {
    log.append("item.restarted", { key: current.key, reason: restart, from_checkpoint: checkpoint?.id ?? null }, current.id);
    checkpoint = undefined;
  }

  ledger.setItemStatus(fence, current.id, "running");
  log.append(
    checkpoint === undefined ? "item.started" : "item.resumed",
    {
      key: current.key,
      ...(checkpoint === undefined ? {} : { checkpoint_id: checkpoint.id, superstep: checkpoint.superstep, phase: checkpoint.phase }),
    },
    current.id,
  );
  try {
    const runner = await runtime.createRunner(itemCtx);
    const input = { campaign: current.campaignId, item: current.id, key: current.key };
    const output =
      checkpoint === undefined
        ? await runner.run(workflow, { input })
        : await runner.resume(
            workflow,
            { input: checkpoint.state.input ?? input },
            { checkpoint },
          );
    if (output.status === "succeeded") {
      ledger.setItemStatus(fence, current.id, "completed");
      log.append("item.completed", { key: current.key }, current.id);
      return { outcome: "completed" };
    }
    const failedStep = output.steps.find((step) => step.status === "failed");
    throw new Error(failedStep?.error ?? `workflow ended with status ${output.status}`);
  } catch (error) {
    if (error instanceof StaleLeaseError) {
      throw error;
    }
    const message = errorText(error);
    if (ledger.getItem(current.id)?.status === "parked") {
      log.append("item.parked", { key: current.key, reason: message }, current.id);
      return { outcome: "parked", error: message };
    }
    ledger.setItemStatus(fence, current.id, "failed");
    log.append("item.failed", { key: current.key, error: message }, current.id);
    return { outcome: "failed", error: message };
  }
}

/** Reads the run log of a state directory (for status and drills). */
export function readRunLog(stateDir: string): ReturnType<typeof readJsonl> {
  return readJsonl(join(resolve(stateDir), LOG_FILE));
}
