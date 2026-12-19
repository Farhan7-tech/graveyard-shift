/**
 * Retryable publication failures.
 *
 * A push or a GitHub call can fail for a reason the owner or time can fix: a token without the right permission (HTTP
 * 401/403, "Permission ... denied", "Authentication failed"), a network error, a timeout, an HTTP 5xx. Such a failure
 * must not conclude the class with a permanent blocker: the step fails, the reason is recorded, and the next run repeats
 * the publication after its normal reconciliation (remote branch, existing pull request), at most MAX_PUBLISH_ATTEMPTS
 * times. A policy refusal (upstream or non-fork repository, a branch outside graveyard/, a diverged or foreign remote
 * head, non-fast-forward) is never retryable.
 *
 * `gatekeeper --retry-class <Class>` (a full class name, or a simple name when it is unambiguous) re-opens a class that an earlier version (or the attempt cap) concluded with a
 * retryable publication blocker, when nothing reached GitHub yet. It supersedes only the publication step and what
 * follows, so the recheck and the certificates are reused and no paid step repeats.
 */
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.js";
import { isRecord } from "../json.js";
import type { JsonlLog } from "../log/jsonl.js";
import type { DrillHold } from "../workflow/hold.js";
import { attemptRelDir, RESULT_FILE, type ItemContext } from "../workflow/step-runner.js";
import { tryLoad } from "../pipeline/nodes.js";
import { SUPERSEDED_FILE } from "../pipeline/staleness.js";
import type { Fence, Ledger } from "../store/ledger.js";
import { GithubError, type GithubClient } from "./github.js";
import { STEP_ORDER, type StepName } from "./state.js";
import { classFileStem, gatekeeperDir, readClassStates, simpleNameOf } from "./summary.js";
import { GatekeeperError, type ClassState } from "./types.js";

/** How many times a class's publication may fail for a retryable reason, across runs, before it becomes a blocker. */
export const MAX_PUBLISH_ATTEMPTS = 3;

/** A publication failure that a later run may clear. It fails the step (and the item); it is never a conclusion. */
export class RetryablePublicationError extends Error {
  override readonly name = "RetryablePublicationError";
}

/** Policy refusals and rejected updates: more attempts change nothing. Checked before anything else. */
const PERMANENT = /refusing|not an ancestor|non-fast-forward|\(fetch first\)|updates were rejected|\[rejected\]|\[remote rejected\]|protected branch|targets .+, not |is (?:merged|closed); it is not reopened/i;

const RETRYABLE: readonly RegExp[] = [
  /(?:answered|returned error:?|http(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*:?\s*(?:401|403|408|429|5\d\d)\b/i,
  /permission\b.*\bdenied/i,
  /authentication failed/i,
  /could not read (?:username|password)/i,
  /bad credentials/i,
  /fetch failed|econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|socket hang up|network|timed? ?out|timeout|aborted/i,
  /could not resolve host|failed to connect|connection (?:reset|refused|timed out)|early eof|hung up unexpectedly|remote end hung up/i,
];

/** Whether a recorded failure text describes a retryable publication failure. */
export function isRetryablePublicationText(text: string): boolean {
  if (PERMANENT.test(text)) return false;
  return RETRYABLE.some((pattern) => pattern.test(text));
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.name === "TimeoutError" || error.name === "AbortError" ? `${error.name}: ` : ""}${error.message}${cause}`;
}

/** The reason when `error` is a retryable publication failure, else undefined (the error then keeps its old handling). */
export function retryableReason(error: unknown): string | undefined {
  if (error instanceof RetryablePublicationError) return error.message;
  if (error instanceof GithubError) {
    const { status } = error;
    return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500 ? error.message : undefined;
  }
  const text = describeError(error);
  return isRetryablePublicationText(text) ? text : undefined;
}

// ---- attempts across runs ----

function attemptsPath(stateDir: string, className: string): string {
  return join(gatekeeperDir(stateDir), "publish-attempts", `${classFileStem(className)}.json`);
}

/**
 * The attempts file an earlier version kept under the simple name. It does not say which class it belongs to, so it is
 * used only when no other recorded class shares the simple name.
 */
function legacyAttemptsPath(stateDir: string, className: string): string | undefined {
  const simple = simpleNameOf(className);
  const sharing = readClassStates(stateDir).filter((s) => s.class === simple || simpleNameOf(s.className) === simple);
  if (sharing.some((s) => s.className !== className)) return undefined;
  const path = join(gatekeeperDir(stateDir), "publish-attempts", `${simple}.json`);
  return existsSync(path) ? path : undefined;
}

export function publishFailures(stateDir: string, className: string): number {
  const current = attemptsPath(stateDir, className);
  const path = existsSync(current) ? current : legacyAttemptsPath(stateDir, className);
  if (path === undefined) return 0;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) && typeof parsed["failures"] === "number" ? parsed["failures"] : 0;
  } catch {
    return 0;
  }
}

/** Counts one more retryable failure of the class and returns the new total. */
export function recordPublishFailure(stateDir: string, className: string, reason: string, at: Date): number {
  const failures = publishFailures(stateDir, className) + 1;
  writeJsonAtomic(attemptsPath(stateDir, className), { class: simpleNameOf(className), className, failures, lastReason: reason, at: at.toISOString() });
  return failures;
}

export function resetPublishFailures(stateDir: string, className: string): void {
  const legacy = legacyAttemptsPath(stateDir, className);
  rmSync(attemptsPath(stateDir, className), { force: true });
  if (legacy !== undefined) rmSync(legacy, { force: true });
}

// ---- --retry-class ----

export interface ReopenInput {
  readonly ledger: Ledger;
  readonly fence: Fence;
  readonly log: JsonlLog;
  readonly hold: DrillHold;
  readonly stateDir: string;
  readonly campaign: string;
  readonly github: GithubClient;
  /** Simple or fully qualified class name. */
  readonly name: string;
}

const PUBLISH_STEPS: readonly StepName[] = ["publish_fix", "publish"];

/** Renames the result file of every attempt of the steps from `from` on; returns how many it touched. */
export function supersedeFrom(ctx: ItemContext, from: StepName): number {
  const doomed = new Set<string>(STEP_ORDER.slice(STEP_ORDER.indexOf(from)));
  let touched = 0;
  for (const attempt of ctx.ledger.listAttempts(ctx.item.id)) {
    if (!doomed.has(attempt.step)) continue;
    const dir = join(ctx.stateDir, attemptRelDir(ctx.item.id, attempt.step, attempt.attempt));
    if (!existsSync(join(dir, RESULT_FILE))) continue;
    renameSync(join(dir, RESULT_FILE), join(dir, SUPERSEDED_FILE));
    touched += 1;
  }
  return touched;
}

/** The publication step whose result concluded the class with a blocker, or undefined. */
function blockedPublication(ctx: ItemContext): StepName | undefined {
  return PUBLISH_STEPS.find((step) => {
    const output = tryLoad(ctx, step);
    const state = output?.["state"];
    return output !== undefined && output["next"] === "conclude" && isRecord(state) && typeof state["blocker"] === "string";
  });
}

/** The state `name` designates: a full class name, or a simple name when exactly one recorded class has it. */
export function resolveClassState(stateDir: string, name: string, flag: string): ClassState {
  const states = readClassStates(stateDir);
  const exact = states.find((s) => s.className === name);
  if (exact !== undefined) return exact;
  const matches = states.filter((s) => s.class === name);
  if (matches.length > 1) {
    throw new GatekeeperError(`${flag} ${name}: the simple name is ambiguous; use one of the full class names: ${matches.map((s) => s.className).join(", ")}.`);
  }
  const [only] = matches;
  if (only === undefined) throw new GatekeeperError(`${flag} ${name}: the Gatekeeper has no recorded state for that class.`);
  return only;
}

/**
 * Re-opens one class whose recorded blocker is a retryable publication failure and which has no branch or pull request
 * on the fork yet. Returns the work item id; the caller makes the coordinator start it again. Throws GatekeeperError
 * (nothing changed) when the class does not qualify.
 */
export async function reopenClass(input: ReopenInput): Promise<string> {
  const flag = "--retry-class";
  const state = resolveClassState(input.stateDir, input.name, flag);
  if (state.blocker === null) throw new GatekeeperError(`${flag} ${input.name}: the class has no recorded blocker; there is nothing to retry.`);
  if (!isRetryablePublicationText(state.blocker)) {
    throw new GatekeeperError(`${flag} ${input.name}: its recorded blocker is not a retryable publication failure, so it is not retried: ${state.blocker}`);
  }
  if ((await input.github.getBranchSha(state.branch)) !== undefined) {
    throw new GatekeeperError(`${flag} ${input.name}: ${state.branch} already exists on the fork; a normal gatekeeper run reconciles it.`);
  }
  const pr = await input.github.findPullRequest(state.branch);
  if (pr !== undefined) throw new GatekeeperError(`${flag} ${input.name}: pull request #${pr.number} already exists for ${state.branch}; a normal gatekeeper run reconciles it.`);
  const key = `gatekeeper:${state.className}:${state.head.slice(0, 12)}`;
  const item = input.ledger.listItems(input.campaign).find((i) => i.key === key);
  if (item === undefined) throw new GatekeeperError(`${flag} ${input.name}: the ledger has no work item ${key}.`);
  const ctx: ItemContext = { ledger: input.ledger, fence: input.fence, log: input.log, item, stateDir: input.stateDir, hold: input.hold };

  const step = blockedPublication(ctx);
  const reopened = item.status === "completed" || item.status === "parked";
  if (reopened && step === undefined) throw new GatekeeperError(`${flag} ${input.name}: the blocker was not recorded by a publication step, so it is not retried: ${state.blocker}`);
  input.log.append("gatekeeper.retry_class", { class: state.class, step: step ?? null, blocker: state.blocker, status: item.status }, item.id);
  if (reopened && step !== undefined) {
    const touched = supersedeFrom(ctx, step);
    input.log.append("item.superseded", { reason: `${flag}: the retryable publication blocker is cleared`, attempts: touched }, item.id);
    input.ledger.setItemStatus(input.fence, item.id, "queued");
  }
  resetPublishFailures(input.stateDir, state.className);
  return item.id;
}
