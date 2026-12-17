import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.js";
import type { JsonObject } from "../json.js";
import { isRecord } from "../json.js";
import type { JsonlLog } from "../log/jsonl.js";
import { canonicalJson, sha256Hex, threadId } from "../store/ids.js";
import type { Fence, Ledger, StepAttempt, WorkItem } from "../store/ledger.js";
import type { DrillHold, HoldPoint } from "./hold.js";

/** Everything a step body of one work item needs. */
export interface ItemContext {
  readonly ledger: Ledger;
  readonly fence: Fence;
  readonly log: JsonlLog;
  readonly item: WorkItem;
  /** Absolute state directory (ledger.sqlite, run.jsonl, artifacts/). */
  readonly stateDir: string;
  readonly hold: DrillHold;
}

export interface StepSpec {
  readonly name: string;
  /** Whether an already completed result may be reused instead of running the step again. Default: always. */
  readonly reusable?: (output: JsonObject) => boolean;
}

export interface AttemptEnv {
  readonly attempt: number;
  /** Absolute attempt directory; its result.json is written only after the body finished. */
  readonly dir: string;
  /** Attempt directory relative to the state directory, with forward slashes. */
  readonly relDir: string;
  /** Recovery-drill hold; does nothing unless the drill armed this point. */
  readonly hold: (point: HoldPoint) => Promise<void>;
}

/** Name of the file that marks an attempt as complete. */
export const RESULT_FILE = "result.json";

export function itemThreadId(ctx: ItemContext): string {
  return threadId(ctx.item.campaignId, ctx.item.id);
}

export function attemptRelDir(itemId: string, step: string, attempt: number): string {
  return `artifacts/${itemId}/${step}-${attempt}`;
}

/** A stored result: the body's output plus a hash proving the file was written completely. */
interface StoredResult {
  readonly output: JsonObject;
  readonly outputHash: string;
}

function outputHashOf(output: JsonObject): string {
  return sha256Hex(canonicalJson(output));
}

/** Reads and validates a result.json; undefined if missing, unreadable or incomplete. */
function readResult(stateDir: string, relDir: string): StoredResult | undefined {
  const path = join(stateDir, relDir, RESULT_FILE);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || parsed.complete !== true || !isRecord(parsed.output) || typeof parsed.output_sha256 !== "string") {
      return undefined;
    }
    const output = parsed.output as JsonObject;
    const outputHash = outputHashOf(output);
    return outputHash === parsed.output_sha256 ? { output, outputHash } : undefined;
  } catch {
    return undefined;
  }
}

/** Output of the latest completed attempt of a step; throws if the step has no complete result. */
export function loadStepOutput(ctx: ItemContext, step: string): JsonObject {
  const done = ctx.ledger.latestCompletedAttempt(ctx.item.id, step);
  const stored = done === undefined ? undefined : readResult(ctx.stateDir, attemptRelDir(ctx.item.id, step, done.attempt));
  if (stored === undefined) {
    throw new Error(`Step ${step} of ${ctx.item.id} has no complete result.`);
  }
  return stored.output;
}

function discardAttempt(ctx: ItemContext, attempt: StepAttempt): void {
  const relDir = attemptRelDir(ctx.item.id, attempt.step, attempt.attempt);
  try {
    rmSync(join(ctx.stateDir, relDir), { recursive: true, force: true });
    ctx.log.append("attempt.discarded", { step: attempt.step, attempt: attempt.attempt, status: attempt.status }, ctx.item.id);
  } catch (error) {
    // An orphaned child may still hold files open (Windows). The directory has no result.json,
    // and a new attempt uses a new directory, so leaving it is safe.
    ctx.log.append(
      "attempt.discard_failed",
      { step: attempt.step, attempt: attempt.attempt, error: error instanceof Error ? error.message : String(error) },
      ctx.item.id,
    );
  }
}

/**
 * Looks for an earlier attempt whose finished result can stand in for a new run: a completed attempt with an
 * intact result.json is reused, a started or unknown one with an intact result.json is adopted.
 */
function reuseEarlierAttempt(
  ctx: ItemContext,
  spec: StepSpec,
  prior: readonly StepAttempt[],
): { output: JsonObject; reused: true; attempt: number } | undefined {
  const { ledger, fence, log, item, stateDir } = ctx;
  const reusable = spec.reusable ?? (() => true);
  for (const attempt of [...prior].reverse()) {
    const relDir = attemptRelDir(item.id, spec.name, attempt.attempt);
    const stored = readResult(stateDir, relDir);
    if (stored === undefined || !reusable(stored.output)) {
      continue;
    }
    if (attempt.status === "completed") {
      if (attempt.outputHash === stored.outputHash) {
        log.append("step.reused", { step: spec.name, attempt: attempt.attempt }, item.id);
        return { output: stored.output, reused: true, attempt: attempt.attempt };
      }
      continue;
    }
    ledger.completeAttempt(fence, item.id, spec.name, attempt.attempt, {
      evidencePath: `${relDir}/${RESULT_FILE}`,
      outputHash: stored.outputHash,
    });
    log.append("attempt.adopted", { step: spec.name, attempt: attempt.attempt, previous_status: attempt.status }, item.id);
    return { output: stored.output, reused: true, attempt: attempt.attempt };
  }
  return undefined;
}

/**
 * Runs one step of an item with attempt bookkeeping.
 *
 * - A completed attempt whose result.json is intact is reused ("step.reused"); the body does not run.
 * - An attempt left "started" or "unknown" that still has a complete result.json is adopted
 *   ("attempt.adopted"): the work finished and only the ledger update was lost.
 * - Any other earlier attempt has no complete result and is discarded ("attempt.discarded").
 * - Otherwise a new attempt runs; every real execution logs "step.executed".
 */
export async function runStep(
  ctx: ItemContext,
  spec: StepSpec,
  body: (env: AttemptEnv) => Promise<JsonObject>,
): Promise<{ output: JsonObject; reused: boolean; attempt: number }> {
  const { ledger, fence, log, item, stateDir } = ctx;
  const prior = ledger.listAttempts(item.id, spec.name);

  const earlier = reuseEarlierAttempt(ctx, spec, prior);
  if (earlier !== undefined) {
    return earlier;
  }

  for (const attempt of prior) {
    if (attempt.status !== "completed") {
      discardAttempt(ctx, attempt);
    }
  }

  const attempt = ledger.beginAttempt(fence, item.id, spec.name, process.pid);
  const relDir = attemptRelDir(item.id, spec.name, attempt);
  const dir = join(stateDir, relDir);
  mkdirSync(dir, { recursive: true });
  log.append("step.executed", { step: spec.name, attempt, pid: process.pid }, item.id);
  try {
    const output = await body({
      attempt,
      dir,
      relDir,
      hold: (point) => ctx.hold.at(spec.name, point, item.id, item.key),
    });
    const outputHash = outputHashOf(output);
    writeJsonAtomic(join(dir, RESULT_FILE), {
      schema: 1,
      complete: true,
      item: item.id,
      step: spec.name,
      attempt,
      output,
      output_sha256: outputHash,
    });
    ledger.completeAttempt(fence, item.id, spec.name, attempt, {
      evidencePath: `${relDir}/${RESULT_FILE}`,
      outputHash,
    });
    log.append("step.completed", { step: spec.name, attempt, output_sha256: outputHash }, item.id);
    return { output, reused: false, attempt };
  } catch (error) {
    // The body ended without a complete result. The attempt keeps no result.json, so it is
    // marked unknown and discarded if the step runs again.
    try {
      ledger.markAttemptUnknown(fence, item.id, spec.name, attempt);
    } catch {
      // A stale owner cannot write; the error below is the one that matters.
    }
    log.append(
      "step.failed",
      { step: spec.name, attempt, error: error instanceof Error ? error.message : String(error) },
      item.id,
    );
    throw error;
  }
}
