import type { JsonlLog } from "../log/jsonl.js";

export const HOLD_STEPS = ["select", "verify", "publish", "report"] as const;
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

/**
 * Parses `<step>:<point>[:<item key>]`. The point "running" exists only for verify
 * (while its child process runs).
 */
export function parseHold(text: string): HoldSpec {
  const first = text.indexOf(":");
  const second = first < 0 ? -1 : text.indexOf(":", first + 1);
  const step = first < 0 ? text : text.slice(0, first);
  const point = first < 0 ? "" : second < 0 ? text.slice(first + 1) : text.slice(first + 1, second);
  const itemKey = second < 0 ? undefined : text.slice(second + 1);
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

/**
 * Recovery-drill hook. Off unless a {@link HoldSpec} was given. At the chosen point it logs
 * "drill.hold" and then waits forever so an external process can kill the coordinator there.
 */
export class DrillHold {
  readonly #spec: HoldSpec | undefined;
  readonly #log: JsonlLog;
  #fired = false;

  constructor(spec: HoldSpec | undefined, log: JsonlLog) {
    this.#spec = spec;
    this.#log = log;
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
    // A never-settling promise alone would not keep the process alive.
    setInterval(() => undefined, 1 << 30);
    await new Promise<never>(() => undefined);
  }
}
