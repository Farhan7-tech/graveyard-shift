import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { redactSecrets } from "../env.js";
import type { JsonValue } from "../json.js";
import { JsonlLog, readJsonl } from "../log/jsonl.js";
import { Ledger, StaleLeaseError, type Fence, type WorkItem } from "../store/ledger.js";
import { DrillHold, type HoldSpec } from "./hold.js";
import { buildItemWorkflow, createItemRunner } from "./item-workflow.js";
import type { ItemContext } from "./step-runner.js";

export interface CampaignItem {
  readonly key: string;
  readonly payload: JsonValue;
}

export interface CoordinatorOptions {
  readonly campaignId: string;
  readonly items: readonly CampaignItem[];
  readonly stateDir: string;
  /** Recovery drill only. */
  readonly hold?: HoldSpec;
  readonly leaseTtlMs?: number;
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
function openLogAndLedger(stateDir: string, runId: string, campaignId: string): { log: JsonlLog; ledger: Ledger } {
  const log = new JsonlLog(join(stateDir, LOG_FILE), { runId, campaign: campaignId });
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
  const { log, ledger } = openLogAndLedger(stateDir, runId, options.campaignId);
  const hold = new DrillHold(options.hold, log);
  const outcomes: CampaignSummary["outcomes"] = [];
  let heartbeat: NodeJS.Timeout | undefined;
  let leaseLost = false;
  try {
    if (log.repairedTornTail) {
      log.append("log.torn_line_repaired", { note: "the previous run was killed while writing a log line" });
    }
    if (hold.armed) {
      const keySuffix = options.hold?.itemKey === undefined ? "" : `:${options.hold.itemKey}`;
      log.append("drill.armed", {
        hold: `${options.hold?.step}:${options.hold?.point}${keySuffix}`,
        warning: "recovery drill mode: the coordinator will stop and wait forever at this point",
      });
    }
    ledger.ensureCampaign(options.campaignId);
    const lease = await acquireLeaseWithWait(ledger, options.campaignId, `${hostname()}:${process.pid}:${runId}`, ttl, options.leaseWaitMs ?? ttl + 1000);
    const held: Fence = { campaignId: lease.campaignId, token: lease.token };
    log.append("campaign.started", { pid: process.pid, fencing_token: held.token, lease_ttl_ms: ttl });
    heartbeat = setInterval(() => {
      try {
        ledger.renewLease(held, ttl);
      } catch (error) {
        if (error instanceof StaleLeaseError) {
          leaseLost = true;
        }
      }
    }, Math.max(250, Math.floor(ttl / 3)));
    heartbeat.unref();

    for (const attempt of ledger.markStartedAttemptsUnknown(held)) {
      log.append(
        "attempt.unknown",
        { step: attempt.step, attempt: attempt.attempt, pid: attempt.pid ?? null, child_pid: attempt.childPid ?? null },
        attempt.itemId,
      );
    }

    for (const wanted of options.items) {
      const { item, created } = ledger.enqueue(held, wanted.key, wanted.payload);
      if (created) {
        log.append("item.enqueued", { key: item.key }, item.id);
      }
    }

    const workflow = buildItemWorkflow();
    const hooksDir = join(stateDir, "empty-git-hooks");
    for (const item of ledger.listItems(options.campaignId)) {
      if (leaseLost) {
        throw new StaleLeaseError(options.campaignId, held.token);
      }
      const outcome = await processItem({ ledger, fence: held, log, item, stateDir, hold }, workflow, hooksDir);
      outcomes.push({ key: item.key, item: item.id, ...outcome });
    }
    const counts = ledger.itemStatusCounts(options.campaignId);
    log.append("campaign.finished", { counts });
    ledger.releaseLease(held);
    return { runId, outcomes };
  } finally {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
    }
    try {
      ledger.close();
    } finally {
      log.close();
    }
  }
}

async function processItem(
  ctx: ItemContext,
  workflow: ReturnType<typeof buildItemWorkflow>,
  hooksDir: string,
): Promise<{ outcome: ItemOutcome; error?: string }> {
  const { ledger, fence, log } = ctx;
  const current: WorkItem = ledger.getItem(ctx.item.id) ?? ctx.item;
  if (current.status === "completed" || current.status === "parked") {
    log.append("item.skipped", { key: current.key, reason: current.status }, current.id);
    return { outcome: "skipped" };
  }
  const itemCtx: ItemContext = { ...ctx, item: current };
  const stored = ledger.latestCheckpoint(`${current.campaignId}:${current.id}`);
  const checkpoint = stored === undefined ? undefined : (JSON.parse(stored.body) as AgentWorkflowCheckpoint);

  if (checkpoint !== undefined && isTerminalCheckpoint(checkpoint)) {
    ledger.setItemStatus(fence, current.id, "completed");
    log.append("item.finalized", { key: current.key, checkpoint_id: checkpoint.id, phase: checkpoint.phase }, current.id);
    return { outcome: "finalized" };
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
    const runner = createItemRunner(itemCtx, { hooksDir });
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
