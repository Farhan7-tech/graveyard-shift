import type { JsonlLog } from "../log/jsonl.js";

/** The item workflow's steps, then the steps of the mutation crew (src/pipeline): baseline, writer, verify and certify. */
export const HOLD_STEPS = ["select", "verify", "publish", "report", "baseline", "writer", "certify"] as const;
export const HOLD_POINTS = ["before-effect", "after-effect", "running"] as const;

export type HoldStep = (typeof HOLD_STEPS)[number];
export type HoldPoint = (typeof HOLD_POINTS)[number];

/** Where the recovery drill wants the coordinator to stop and wait to be killed. */
export interface HoldSpec {
  readonly step: HoldStep;
  readonly point: HoldPoint;
  /** Only hold for the item with this key; without it, the first item that reaches the point. */
  readonly itemKey?: string;
}

/** Splits `<step>:<point>[:<item key>]` at the first two colons; missing parts are "" or undefined. */
function splitHold(text: string): { step: string; point: string; itemKey: string | undefined } {
  const first = text.indexOf(":");
  if (first < 0) {
    return { step: text, point: "", itemKey: undefined };
  }
  const second = text.indexOf(":", first + 1);
  if (second < 0) {
    return { step: text.slice(0, first), point: text.slice(first + 1), itemKey: undefined };
  }
  return { step: text.slice(0, first), point: text.slice(first + 1, second), itemKey: text.slice(second + 1) };
}

/**
 * Parses `<step>:<point>[:<item key>]`. The point "running" exists only for verify
 * (while its child process runs).
 */
export function parseHold(text: string): HoldSpec {
  const { step, point, itemKey } = splitHold(text);
  if (!(HOLD_STEPS as readonly string[]).includes(step)) {
    throw new Error(`Invalid --hold step "${step}"; expected one of ${HOLD_STEPS.join(", ")}.`);
  }
  if (!(HOLD_POINTS as readonly string[]).includes(point)) {
    throw new Error(`Invalid --hold point "${point}"; expected one of ${HOLD_POINTS.join(", ")}.`);
  }
  if (point === "running" && step !== "verify") {
    throw new Error('The hold point "running" exists only for the verify step.');
  }
  if (itemKey === "") {
    throw new Error("Invalid --hold: empty item key.");
  }
  return { step: step as HoldStep, point: point as HoldPoint, ...(itemKey === undefined ? {} : { itemKey }) };
}

export type HoldAction = (at: { readonly step: string; readonly point: HoldPoint; readonly itemKey: string }) => void | Promise<void>;

/**
 * Recovery-drill hook. Off unless a {@link HoldSpec} was given. At the chosen point it logs
 * "drill.hold" and then waits forever so an external process can kill the coordinator there.
 */
export class DrillHold {
  readonly #spec: HoldSpec | undefined;
  readonly #log: JsonlLog;
  #fired = false;

  readonly #action: HoldAction | undefined;

  /** `action` replaces the wait-forever with a callback (tests use it to simulate a crash by throwing). */
  constructor(spec: HoldSpec | undefined, log: JsonlLog, action?: HoldAction) {
    this.#spec = spec;
    this.#log = log;
    this.#action = action;
  }

  get armed(): boolean {
    return this.#spec !== undefined;
  }

  async at(step: string, point: HoldPoint, itemId: string, itemKey: string): Promise<void> {
    const spec = this.#spec;
    if (spec === undefined || this.#fired || spec.step !== step || spec.point !== point) {
      return;
    }
    if (spec.itemKey !== undefined && spec.itemKey !== itemKey) {
      return;
    }
    this.#fired = true;
    this.#log.append(
      "drill.hold",
      {
        step,
        point,
        item_key: itemKey,
        pid: process.pid,
        warning: "recovery drill hold: waiting forever to be killed; never enabled in normal runs",
      },
      itemId,
    );
    if (this.#action !== undefined) {
      await this.#action({ step, point, itemKey });
      return;
    }
    // A never-settling promise alone would not keep the process alive.
    setInterval(() => undefined, 1 << 30);
    await new Promise<never>(() => undefined);
  }
}
