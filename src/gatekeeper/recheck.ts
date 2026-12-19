/**
 * Rechecking all accepted tests of a class together at its head, through the existing Docker verifier.
 *
 * The verifier is given one candidate: the head's whole test file, with a cluster made of every mutation the accepted
 * tests of the class killed plus every member of the accepted items' original clusters. It runs the original runs, the
 * full suite and PIT, and its verdict must show every killed mutation still killed by the new test class. Anything
 * less is a blocker, never a partial pass. The other members only get their real outcome at the head recorded.
 */
import { createHash } from "node:crypto";
import { compareCodeUnits } from "../compare.js";
import type { Candidate, Cluster, MutationRef, VerifyVerdict } from "../contracts.js";
import { toRef } from "../pipeline/plan.js";
import { verifyRound } from "../pipeline/verify-step.js";
import { testClassNameFor } from "../writer/tirion-writer.js";
import type { ItemContext } from "../workflow/step-runner.js";
import { clip, loadItemEvidence, type GatekeeperDeps } from "./state.js";
import { GatekeeperError, type ClassState } from "./types.js";

/** The kill obligations: every mutation of the class the accepted tests killed, from the baseline, by key. */
function killObligations(deps: GatekeeperDeps, state: ClassState): MutationRef[] {
  const killed = deps.store
    .mutations(deps.campaign)
    .filter((m) => m.state === "killed" && m.className === state.className)
    .map((m) => m.key)
    .sort(compareCodeUnits);
  if (killed.length === 0) throw new GatekeeperError(`The ledger records no killed mutation of ${state.className}.`);
  const refs: MutationRef[] = [];
  for (const key of killed) {
    const baseline = deps.baselineMutations.find((m) => m.key === key);
    if (baseline === undefined) throw new GatekeeperError(`The killed mutation ${key} is not in the baseline report.`);
    refs.push(toRef(baseline));
  }
  return refs;
}

/** Every mutation the accepted tests of the class killed, as a cluster (what the Writer is asked to keep killing). */
export function classCluster(deps: GatekeeperDeps, state: ClassState): Cluster {
  const refs = killObligations(deps, state);
  const digest = createHash("sha256").update(`${state.className}\n${refs.map((m) => m.key).join(",")}`).digest("hex").slice(0, 16);
  return { id: `gk_${digest}`, className: state.className, method: "*", descriptor: "", mutations: refs };
}

/** The mutations the recheck verifies: the kill obligations and the original scout cluster members of the accepted items. */
export interface RecheckCluster {
  readonly cluster: Cluster;
  /** The kill obligations (a subset of the cluster): each must still be killed by the class test file at the head. */
  readonly obligations: readonly MutationRef[];
}

/**
 * The cluster of the class recheck is the union of (a) every mutation the accepted tests killed and (b) every member of
 * every accepted item's original scout cluster, so that the verdict keeps the head outcome of each original member,
 * unchanged survivors included. Only (a) is an obligation.
 */
export function recheckCluster(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState): RecheckCluster {
  const obligations = killObligations(deps, state);
  const byKey = new Map<string, MutationRef>(obligations.map((m) => [m.key, m] as const));
  const members = new Set<string>();
  for (const itemId of state.items) {
    for (const ref of loadItemEvidence(ctx, itemId).cluster.mutations) {
      if (ref.className !== state.className) {
        throw new GatekeeperError(`The cluster of ${itemId} holds the mutation ${ref.displayId} of ${ref.className}, not of ${state.className}.`);
      }
      members.add(ref.key);
      if (!byKey.has(ref.key)) byKey.set(ref.key, ref);
    }
  }
  const mutations = [...byKey.values()].sort((a, b) => compareCodeUnits(a.key, b.key));
  const killed = obligations.map((m) => m.key).sort(compareCodeUnits);
  const digest = createHash("sha256")
    .update(`${state.className}\n${killed.join(",")}\n${[...members].sort(compareCodeUnits).join(",")}`)
    .digest("hex")
    .slice(0, 16);
  return { cluster: { id: `gk_${digest}`, className: state.className, method: "*", descriptor: "", mutations }, obligations };
}

export interface HeadCandidate {
  readonly state: ClassState;
  readonly content: string;
  readonly sessionId: string;
  readonly round: number;
}

export function headCandidate(cluster: Cluster, input: HeadCandidate): Candidate {
  return {
    clusterId: cluster.id,
    className: input.state.className,
    testPath: input.state.testPath,
    testClassName: testClassNameFor(input.state.className),
    content: input.content,
    contentSha256: createHash("sha256").update(input.content, "utf8").digest("hex"),
    baseCommit: input.state.base,
    previousContent: null,
    round: input.round,
    tirionSessionId: input.sessionId,
  };
}

export interface RecheckResult {
  readonly verdict: VerifyVerdict;
  readonly cluster: Cluster;
  readonly candidate: Candidate;
}

/**
 * Verifies the content as the class's one test file. Durable: every container phase is a step of the class item named
 * after the round. An infrastructure failure throws (the next run repeats it); a failed verdict is a blocker.
 */
export async function recheckContent(ctx: ItemContext, deps: GatekeeperDeps, input: HeadCandidate, what: string): Promise<RecheckResult> {
  const { cluster, obligations } = recheckCluster(ctx, deps, input.state);
  const candidate = headCandidate(cluster, input);
  const result = await verifyRound(ctx, deps, { round: input.round, candidate, cluster });
  if (result.kind === "infrastructure") {
    throw new Error(`${what}: verification ${result.stage} could not run (${result.reason}): ${result.message}`);
  }
  const { verdict } = result;
  if (!verdict.passed) throw new GatekeeperError(clip(`${what}: the verifier rejected the class test file at ${verdict.stage}: ${verdict.reasons.join("; ")}`));
  const killed = new Set(verdict.newlyKilled);
  const lost = obligations.filter((m) => !killed.has(m.key));
  if (lost.length > 0) {
    throw new GatekeeperError(clip(`${what}: ${lost.length} accepted kill(s) are not attributed to the test class together: ${lost.map((m) => m.displayId).join(", ")}`));
  }
  return { verdict, cluster, candidate };
}
