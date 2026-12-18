/**
 * Work that was done against an older state of the campaign.
 *
 * Items run one after another, but an item can be resumed (or retried) after other items were accepted. Two things can
 * then be out of date:
 *
 *  - the scout's cluster still names mutations that an accepted test has killed since (no paid call may target them);
 *  - a candidate was written on top of an older head of the class's test file; committing it on the newer head would
 *    silently remove the test methods the newer accepted commits added.
 *
 * In both cases the item starts again from its first node. The saved results that no longer fit are superseded: their
 * result.json is renamed (kept as evidence), so no step reuses them and the later steps write new ones.
 */
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Candidate, Cluster } from "../contracts.js";
import type { JsonObject } from "../json.js";
import { attemptRelDir, loadStepOutput, RESULT_FILE, type ItemContext } from "../workflow/step-runner.js";
import type { CrewDeps } from "./context.js";
import { showFile } from "./git.js";

export const SUPERSEDED_FILE = "result.superseded.json";

/** The decision steps whose saved output can be superseded. */
const DECISION_STEPS = ["scout", "accept_brief", "write_verify", "accept_audit"] as const;

/** True when the step's newest completed attempt was superseded by a restart. */
export function isSuperseded(ctx: ItemContext, step: string): boolean {
  const done = ctx.ledger.latestCompletedAttempt(ctx.item.id, step);
  if (done === undefined) return false;
  const dir = join(ctx.stateDir, attemptRelDir(ctx.item.id, step, done.attempt));
  return !existsSync(join(dir, RESULT_FILE)) && existsSync(join(dir, SUPERSEDED_FILE));
}

/** Output of the step's newest completed attempt; undefined when it has none or it was superseded. */
export function tryLoad(ctx: ItemContext, step: string): JsonObject | undefined {
  if (ctx.ledger.latestCompletedAttempt(ctx.item.id, step) === undefined || isSuperseded(ctx, step)) return undefined;
  return loadStepOutput(ctx, step);
}

/** Current head of the class: the newest accepted commit of the class by another item, else the base commit. */
export function classHead(deps: CrewDeps, campaignId: string, className: string, itemId: string): string {
  return deps.store.lastAcceptedForClass(campaignId, className, itemId)?.commit ?? deps.settings.target.baseCommit;
}

/**
 * Why `candidate` no longer fits the class head, or undefined when the test file at the head is exactly what the
 * candidate was written against (its previous content, or the file of the base commit for a first test).
 */
export async function candidateStaleReason(
  deps: CrewDeps,
  where: { readonly campaignId: string; readonly className: string; readonly itemId: string },
  candidate: Pick<Candidate, "testPath" | "previousContent">,
): Promise<string | undefined> {
  const s = deps.settings;
  const head = classHead(deps, where.campaignId, where.className, where.itemId);
  const writtenAgainst = candidate.previousContent ?? (await showFile(s.targetRepo, s.hooksDir, s.target.baseCommit, candidate.testPath));
  const current = await showFile(s.targetRepo, s.hooksDir, head, candidate.testPath);
  if (current === writtenAgainst) return undefined;
  return `${candidate.testPath} at the class head ${head.slice(0, 12)} is not the file the candidate was written against; another accepted test changed it`;
}

/** Keys of the scout's cluster that an accepted test has killed since the scout ran. */
export function killedSinceScout(deps: CrewDeps, campaignId: string, scout: JsonObject): string[] {
  const cluster = scout["cluster"] as unknown as Cluster | undefined;
  if (cluster === undefined) return [];
  const killed = deps.store.killedKeys(campaignId);
  return cluster.mutations.filter((m) => killed.has(m.key)).map((m) => m.key);
}

interface Restart {
  readonly reason: string;
  /** Does a step name belong to the work that is superseded? */
  readonly supersedes: (step: string) => boolean;
}

const NOTHING = (): boolean => false;

function isCandidateStep(step: string): boolean {
  return ["write_verify", "accept_audit", "certify"].includes(step) || step.startsWith("writer-r") || step.startsWith("verify-r");
}

/** Renames the result file of every attempt of the superseded steps; returns how many attempts it touched. */
function supersede(ctx: ItemContext, supersedes: (step: string) => boolean): number {
  let touched = 0;
  for (const attempt of ctx.ledger.listAttempts(ctx.item.id)) {
    if (!supersedes(attempt.step)) continue;
    const dir = join(ctx.stateDir, attemptRelDir(ctx.item.id, attempt.step, attempt.attempt));
    if (!existsSync(join(dir, RESULT_FILE))) continue;
    renameSync(join(dir, RESULT_FILE), join(dir, SUPERSEDED_FILE));
    touched += 1;
  }
  return touched;
}

async function staleness(ctx: ItemContext, deps: CrewDeps): Promise<Restart | undefined> {
  const pending = DECISION_STEPS.find((step) => isSuperseded(ctx, step));
  if (pending !== undefined) return { reason: `an earlier restart of the item is unfinished (${pending} was superseded)`, supersedes: NOTHING };
  const scout = tryLoad(ctx, "scout");
  if (scout === undefined || scout["terminal"] !== null) return undefined;
  // A finished certification is never restarted: its commit exists and only the record is missing.
  if (typeof tryLoad(ctx, "certify")?.["commit"] === "string") return undefined;
  const campaignId = ctx.item.campaignId;
  const writeVerify = tryLoad(ctx, "write_verify");
  if (writeVerify === undefined) {
    const killed = killedSinceScout(deps, campaignId, scout);
    if (killed.length === 0) return undefined;
    const reason = `${killed.length} mutation(s) of the scouted cluster were killed since by accepted tests; the cluster is scouted again`;
    return { reason, supersedes: (step) => step === "scout" || step === "accept_brief" };
  }
  const candidate = writeVerify["candidate"] as unknown as Candidate | null | undefined;
  if (candidate === null || candidate === undefined) return undefined;
  const cluster = scout["cluster"] as unknown as Cluster;
  const stale = await candidateStaleReason(deps, { campaignId, className: cluster.className, itemId: ctx.item.id }, candidate);
  return stale === undefined ? undefined : { reason: stale, supersedes: isCandidateStep };
}

/**
 * Decides whether a saved checkpoint of the item may be resumed. When it may not, the saved work that no longer fits
 * is superseded and the reason is returned: the item then starts again from its first node, reusing only what still fits.
 */
export async function restartIfStale(ctx: ItemContext, deps: CrewDeps): Promise<string | undefined> {
  const restart = await staleness(ctx, deps);
  if (restart === undefined) return undefined;
  const touched = supersede(ctx, restart.supersedes);
  ctx.log.append("item.superseded", { reason: restart.reason, attempts: touched }, ctx.item.id);
  return restart.reason;
}
