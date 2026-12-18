/**
 * Plumbing shared by the Gatekeeper's workflow steps: the dependencies, the class state carried from step to step, the
 * evidence of an accepted item, and the common shape of a step.
 */
import type { AuditVerdict, Candidate, Cluster, CostRecord, VerifyVerdict } from "../contracts.js";
import { redactSecrets } from "../env.js";
import { isRecord, type JsonObject } from "../json.js";
import { tryLoad, toJson } from "../pipeline/nodes.js";
import type { CrewDeps } from "../pipeline/context.js";
import { loadStepOutput, runStep, type AttemptEnv, type ItemContext } from "../workflow/step-runner.js";
import type { GatekeeperConfig } from "./config.js";
import type { GithubClient } from "./github.js";
import type { GitPublisher } from "./publisher.js";
import type { SonarClient } from "./sonar.js";
import { persistClassState } from "./summary.js";
import { GatekeeperError, type ClassState } from "./types.js";

export interface GatekeeperDeps extends CrewDeps {
  readonly campaign: string;
  readonly config: GatekeeperConfig;
  readonly github: GithubClient;
  readonly sonar: SonarClient;
  readonly publisher: GitPublisher;
  readonly sonarTimeoutMs: number;
  readonly sonarPollMs: number;
  /**
   * Post-run revalidation (`--revalidate-class`): the classes in this set stop after the reissue step with publication
   * not performed. Filled in when the run starts; absent for a normal run.
   */
  readonly revalidate?: { readonly classes: ReadonlySet<string> };
}

/** The steps of the class workflow, in the order they can run. */
export const STEP_ORDER = [
  "prepare",
  "recheck",
  "reissue",
  "publish",
  "sonar",
  "decide",
  "correct",
  "audit",
  "accept_fix",
  "reissue_fix",
  "publish_fix",
  "sonar_fix",
  "decide_fix",
  "externalize",
  "conclude",
] as const;

export type StepName = (typeof STEP_ORDER)[number];

/** Payload of a Gatekeeper work item. */
export interface ClassPayload {
  readonly kind: "gatekeeper";
  readonly className: string;
}

export function classNameOf(ctx: ItemContext): string {
  const payload = ctx.item.payload;
  if (!isRecord(payload) || payload["kind"] !== "gatekeeper" || typeof payload["className"] !== "string") {
    throw new Error(`Work item ${ctx.item.key} is not a Gatekeeper item.`);
  }
  return payload["className"];
}

/** The class state the newest completed step left. */
export function lastState(ctx: ItemContext): ClassState | undefined {
  for (const step of [...STEP_ORDER].reverse()) {
    const output = tryLoad(ctx, step);
    const state = output?.["state"];
    if (isRecord(state)) return state as unknown as ClassState;
  }
  return undefined;
}

export function requireState(ctx: ItemContext): ClassState {
  const state = lastState(ctx);
  if (state === undefined) throw new Error(`The class workflow of ${ctx.item.key} has no state yet.`);
  return state;
}

export function persist(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState): void {
  persistClassState(ctx.stateDir, deps.campaign, state, deps.now());
}

export function clip(text: string, max = 600): string {
  const clean = redactSecrets(text).replaceAll(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

export interface Advance {
  readonly next: string;
  readonly state: ClassState;
  readonly extra?: JsonObject;
}

/** A step ends the class here with a blocker. */
export function blocked(state: ClassState, reason: string): Advance {
  return { next: "conclude", state: { ...state, blocker: clip(reason) } };
}

/**
 * One tool step of the class workflow: durable (a finished result is reused), starting from the state the previous step
 * left, saving the state it ends with. A refusal (GatekeeperError) ends the class with a blocker; any other error fails
 * the item so that the next run repeats the step.
 */
export async function classStep(
  ctx: ItemContext,
  deps: GatekeeperDeps,
  name: StepName,
  body: (prev: ClassState, env: AttemptEnv) => Promise<Advance>,
): Promise<JsonObject> {
  const result = await runStep(ctx, { name }, async (env) => {
    const prev = requireState(ctx);
    let advance: Advance;
    try {
      advance = await body(prev, env);
    } catch (error) {
      if (!(error instanceof GatekeeperError)) throw error;
      advance = blocked(prev, error.message);
    }
    persist(ctx, deps, advance.state);
    ctx.log.append("gatekeeper.step", { step: name, next: advance.next, head: advance.state.head, blocker: advance.state.blocker }, ctx.item.id);
    return toJson({ next: advance.next, state: advance.state, ...advance.extra });
  });
  return result.output;
}

/** The context of an accepted item of the campaign, to read its step outputs. */
export function itemContext(ctx: ItemContext, itemId: string): ItemContext {
  const item = ctx.ledger.getItem(itemId);
  if (item === undefined) throw new GatekeeperError(`The accepted item ${itemId} is not in the ledger.`);
  return { ...ctx, item };
}

/** What an accepted item's own steps recorded, needed to reissue its certificate. */
export interface ItemEvidence {
  readonly cluster: Cluster;
  readonly candidate: Candidate;
  readonly verdict: VerifyVerdict;
  readonly writerCosts: readonly CostRecord[];
  readonly nonKillingTests: readonly string[];
  readonly audit: AuditVerdict;
}

export function loadItemEvidence(ctx: ItemContext, itemId: string): ItemEvidence {
  const own = itemContext(ctx, itemId);
  try {
    const wv = loadStepOutput(own, "write_verify");
    const nonKilling = wv["nonKillingTests"];
    return {
      cluster: loadStepOutput(own, "scout")["cluster"] as unknown as Cluster,
      candidate: wv["candidate"] as unknown as Candidate,
      verdict: wv["verdict"] as unknown as VerifyVerdict,
      writerCosts: wv["writerCosts"] as unknown as CostRecord[],
      nonKillingTests: Array.isArray(nonKilling) ? (nonKilling as unknown[]).filter((t): t is string => typeof t === "string") : [],
      audit: loadStepOutput(own, "accept_audit")["audit"] as unknown as AuditVerdict,
    };
  } catch (error) {
    if (error instanceof GatekeeperError) throw error;
    throw new GatekeeperError(`The recorded evidence of ${itemId} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}
