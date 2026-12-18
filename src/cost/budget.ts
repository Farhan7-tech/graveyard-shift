/**
 * The budget rules of a campaign that go beyond one reservation:
 *
 *  - admission of a new item needs the remaining budget to cover the worst case of one item plus a finishing reserve;
 *  - the limit is pinned to the campaign on its first start; a later start with another limit is refused unless the
 *    operator raises it on purpose (and only upwards).
 *
 * What the limit guarantees: a model call is refused when its reservation would take spent + reserved past the limit,
 * and an item is only admitted with its whole worst case and the finishing reserve still available. The limit can then
 * be passed only by an item that costs more than its caps allow (a call is stopped by its cap after the fact, so one
 * call can end above its reservation); such an overshoot is recorded by the ledger, and is absorbed by the finishing
 * reserve before it reaches the limit. See `maxLimitOvershootUsd`.
 */
import type { CostSummary } from "./ledger.js";

export const FINISH_RESERVE_VARIABLE = "GRAVEYARD_FINISH_RESERVE_USD";
export const DEFAULT_FINISH_RESERVE_USD = 1;

/** The finishing reserve from the environment: a finite number of at least 0, default 1 USD. */
export function finishReserveFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env[FINISH_RESERVE_VARIABLE];
  if (raw === undefined || raw.trim() === "") return DEFAULT_FINISH_RESERVE_USD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${FINISH_RESERVE_VARIABLE} must be a number of at least 0, got ${raw}`);
  return value;
}

export interface AdmissionInput {
  readonly remainingUsd: number;
  readonly worstCaseItemUsd: number;
  readonly finishReserveUsd: number;
}

/** A text when no new item may start, undefined when one may. */
export function admissionRefusal(input: AdmissionInput): string | undefined {
  if (input.remainingUsd < 0) {
    return `the budget is overspent by ${(-input.remainingUsd).toFixed(4)} USD`;
  }
  const needed = input.worstCaseItemUsd + input.finishReserveUsd;
  if (input.remainingUsd >= needed) return undefined;
  return (
    `the remaining budget ${input.remainingUsd.toFixed(4)} USD is below the worst case of one item ` +
    `(${input.worstCaseItemUsd.toFixed(4)} USD) plus the finishing reserve (${input.finishReserveUsd.toFixed(4)} USD)`
  );
}

/** Which part of the budget the next item needs, for the plan log. */
export function admissionThresholdUsd(input: Pick<AdmissionInput, "worstCaseItemUsd" | "finishReserveUsd">): number {
  return input.worstCaseItemUsd + input.finishReserveUsd;
}

/**
 * The most the limit can be passed by, given that the call caps hold: an item may overshoot the caps by `itemOvershootUsd`
 * in total; the part of that which the finishing reserve absorbs never reaches the limit.
 */
export function maxLimitOvershootUsd(itemOvershootUsd: number, finishReserveUsd: number): number {
  return Math.max(0, itemOvershootUsd - finishReserveUsd);
}

/** A one-line account of the ledger's overshoot for a log or the status. */
export function overshootNote(summary: Pick<CostSummary, "overshootCalls" | "overshootUsd">): string {
  return summary.overshootCalls === 0
    ? "no call has cost more than its reservation"
    : `${summary.overshootCalls} call(s) cost ${summary.overshootUsd.toFixed(4)} USD more than their reservations`;
}

export interface LimitDecision {
  readonly limitUsd: number;
  /** The pinned limit that was replaced, when the operator raised it. */
  readonly raisedFrom: number | null;
}

/**
 * Decides the limit of a start. `pinned` is the limit stored with the campaign (null on the first start).
 * The same limit passes; a different one is refused unless `raise` is set and the new limit is higher.
 */
export function decideLimit(pinned: number | null, requested: number, raise: boolean): LimitDecision {
  if (pinned === null || Math.abs(pinned - requested) < 1e-9) return { limitUsd: pinned ?? requested, raisedFrom: null };
  if (!raise) {
    throw new Error(
      `This campaign is pinned to --limit-usd ${pinned}; ${requested} was given. ` +
        "Start it with the same limit, or pass --raise-limit to raise it on purpose.",
    );
  }
  if (requested < pinned) {
    throw new Error(`--raise-limit only raises the limit: ${requested} is below the pinned limit ${pinned}.`);
  }
  return { limitUsd: requested, raisedFrom: pinned };
}
