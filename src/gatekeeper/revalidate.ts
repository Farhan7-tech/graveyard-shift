/**
 * `gatekeeper --revalidate-class <FullClassName>`: a guarded, publication-free revalidation of a class in a post-run copy
 * of a finished campaign state (see postrun-copy.ts).
 *
 * A class that concluded at `recheck` or `reissue` with a blocker (for example because of a recheck defect that was fixed
 * afterwards) is re-opened from `recheck` on, using the same supersede mechanism as --retry-class. It stops after the
 * reissue step: no push, no pull request, no SonarQube, no correction, no model call. The clients it is given refuse
 * every such call, so a step that would need one fails the class with a clear blocker instead.
 *
 * Phase results (`verify-r*`) of the class item are reused by the verifier only when their stored files are intact and were
 * made from the same image, arguments and source tar; the log says which were reused and which ran again.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { isRecord } from "../json.js";
import type { JsonlLog } from "../log/jsonl.js";
import { runGit } from "../pipeline/git.js";
import { tryLoad } from "../pipeline/nodes.js";
import type { ProviderPair } from "../pipeline/context.js";
import type { Fence, Ledger } from "../store/ledger.js";
import { readRunLog } from "../workflow/coordinator.js";
import { attemptRelDir, RESULT_FILE, type ItemContext } from "../workflow/step-runner.js";
import type { DrillHold } from "../workflow/hold.js";
import type { GatekeeperConfig } from "./config.js";
import { assertSafeFork, type GithubClient } from "./github.js";
import type { GitPublisher } from "./publisher.js";
import { resolveClassState, supersedeFrom } from "./retry.js";
import type { SonarClient } from "./sonar.js";
import type { StepName } from "./state.js";
import { GatekeeperError, type ClassState } from "./types.js";

export const REVALIDATE_FLAG = "--revalidate-class";

/** The steps whose blocker a revalidation may clear. */
const REVALIDATABLE: readonly StepName[] = ["recheck", "reissue"];

const NO_PUBLICATION = "post-run revalidation: publication is disabled";

/** The step among recheck and reissue whose result concluded the class with a blocker, or undefined. */
function blockedStep(ctx: ItemContext): StepName | undefined {
  return REVALIDATABLE.find((step) => {
    const output = tryLoad(ctx, step);
    const state = output?.["state"];
    return output !== undefined && output["next"] === "conclude" && isRecord(state) && typeof state["blocker"] === "string";
  });
}

export interface RevalidateInput {
  readonly ledger: Ledger;
  readonly fence: Fence;
  readonly log: JsonlLog;
  readonly hold: DrillHold;
  readonly stateDir: string;
  readonly campaign: string;
  /** Full class names (a simple name only when exactly one recorded class has it). */
  readonly names: readonly string[];
}

export interface Revalidating {
  readonly className: string;
  readonly itemId: string;
}

/** The verify-r* phase attempts the class item has on record and whether their stored files are still in this state. */
function recordedPhases(ctx: ItemContext): { step: string; attempt: number; status: string; stored: boolean }[] {
  return ctx.ledger
    .listAttempts(ctx.item.id)
    .filter((a) => a.step.startsWith("verify-r"))
    .map((a) => ({
      step: a.step,
      attempt: a.attempt,
      status: a.status,
      stored: existsSync(join(ctx.stateDir, attemptRelDir(ctx.item.id, a.step, a.attempt), RESULT_FILE)),
    }));
}

/**
 * Checks every named class first (nothing changes when one is refused), then re-opens each from `recheck` on and
 * queues it. Throws GatekeeperError for a class that does not qualify.
 */
export function reopenForRevalidation(input: RevalidateInput): Revalidating[] {
  const prepared = input.names.map((name) => {
    const state = resolveClassState(input.stateDir, name, REVALIDATE_FLAG);
    if (state.blocker === null) throw new GatekeeperError(`${REVALIDATE_FLAG} ${name}: the class has no recorded blocker; there is nothing to revalidate.`);
    const key = `gatekeeper:${state.className}:${state.head.slice(0, 12)}`;
    const item = input.ledger.listItems(input.campaign).find((i) => i.key === key);
    if (item === undefined) throw new GatekeeperError(`${REVALIDATE_FLAG} ${name}: the ledger has no work item ${key}.`);
    const ctx: ItemContext = { ledger: input.ledger, fence: input.fence, log: input.log, item, stateDir: input.stateDir, hold: input.hold };
    const step = blockedStep(ctx);
    if (step === undefined) {
      throw new GatekeeperError(`${REVALIDATE_FLAG} ${name}: its recorded blocker was not raised at recheck or reissue, so it is not revalidated: ${state.blocker}`);
    }
    return { state, ctx, step };
  });
  const seen = new Set<string>();
  for (const { state } of prepared) {
    if (seen.has(state.className)) throw new GatekeeperError(`${REVALIDATE_FLAG} ${state.className} is named twice.`);
    seen.add(state.className);
  }
  return prepared.map(({ state, ctx, step }) => {
    const phases = recordedPhases(ctx);
    input.log.append("gatekeeper.revalidate", { class: state.className, head: state.head, previousBlocker: state.blocker, step }, ctx.item.id);
    input.log.append(
      "gatekeeper.revalidate_phases_on_record",
      {
        phases,
        note: "A phase result is reused only if its stored files are intact and it was made from the same image, arguments and source tar; otherwise the phase runs again. verify.phase events say which (reused: true or false).",
      },
      ctx.item.id,
    );
    const touched = supersedeFrom(ctx, "recheck");
    input.log.append("item.superseded", { reason: `${REVALIDATE_FLAG}: the blocker raised at ${step} is revalidated`, attempts: touched }, ctx.item.id);
    input.ledger.setItemStatus(input.fence, ctx.item.id, "queued");
    return { className: state.className, itemId: ctx.item.id };
  });
}

/** Logs which verify phases this revalidation reused and which it ran again (the events since `gatekeeper.revalidate`). */
export function logRevalidationPhases(ctx: ItemContext): void {
  const records = readRunLog(ctx.stateDir).records;
  let start = -1;
  records.forEach((r, i) => {
    if (r.event === "gatekeeper.revalidate" && r.item === ctx.item.id) start = i;
  });
  const phases = records
    .slice(start + 1)
    .filter((r) => r.event === "verify.phase" && r.item === ctx.item.id)
    .map((r) => ({ phase: String(r["phase"]), round: Number(r["round"]), reused: r["reused"] === true }));
  const reused = phases.filter((p) => p.reused).length;
  ctx.log.append("gatekeeper.revalidate_phases", { phases, reused, rerun: phases.length - reused }, ctx.item.id);
}

// ---- guards: what a revalidation is never allowed to reach ----

function refusal(what: string): GatekeeperError {
  return new GatekeeperError(`${NO_PUBLICATION}; ${what} is not performed.`);
}

/** GitHub for reads only: the fork's repository, branches and pull requests. Every write is refused. */
export function readOnlyGithub(inner: GithubClient): GithubClient {
  return {
    getRepo: () => inner.getRepo(),
    getBranchSha: (branch) => inner.getBranchSha(branch),
    findPullRequest: (branch) => inner.findPullRequest(branch),
    createDraftPullRequest: () => Promise.reject(refusal("opening a pull request")),
    updatePullRequest: () => Promise.reject(refusal("updating a pull request")),
  };
}

export function refusingPublisher(): GitPublisher {
  return {
    isAncestor: () => Promise.reject(refusal("a branch check against the fork")),
    push: () => Promise.reject(refusal("a push")),
    checkAccess: () => Promise.reject(refusal("a push access check")),
  };
}

export function refusingSonar(): SonarClient {
  return {
    listPullRequests: () => Promise.reject(refusal("a SonarQube query")),
    projectStatus: () => Promise.reject(refusal("a SonarQube query")),
    openIssues: () => Promise.reject(refusal("a SonarQube query")),
    dashboardUrl: () => {
      throw refusal("a SonarQube query");
    },
  };
}

/** A model provider that refuses every call: a revalidation makes no model call of any kind. */
export function refusingProviders(model: string): ProviderPair {
  const provider: ModelProvider = {
    id: model,
    supports: ["text"],
    billing: "free",
    generate: () => Promise.reject(refusal("a model call")),
  };
  return { triager: provider, auditor: provider };
}

// ---- the fork-only publication plan ----

export interface PublicationPlanClass {
  readonly class: string;
  readonly className: string;
  readonly repository: string;
  readonly branch: string;
  readonly head: string;
  readonly testPath: string;
  readonly filesChanged: readonly string[];
  readonly items: number;
  readonly problem: string | null;
  readonly remoteBranch: string | null;
  readonly pullRequest: number | null;
}

export interface PublicationPlanInput {
  readonly states: readonly ClassState[];
  readonly github: GithubClient;
  readonly config: GatekeeperConfig;
  readonly repo: string;
  readonly hooksDir: string;
}

async function filesChanged(input: PublicationPlanInput, state: ClassState): Promise<string[]> {
  const result = await runGit(input.repo, input.hooksDir, ["diff", "--name-only", "--no-renames", state.base, state.head]);
  return result.code === 0 ? result.stdout.split("\n").filter((l) => l !== "") : [];
}

/**
 * What publishing the revalidated classes would do, as `--dry-run` shows it: read-only against the fork, never a write.
 * A class whose recorded state still has a blocker is reported with that as its problem.
 */
export async function publicationPlan(input: PublicationPlanInput): Promise<PublicationPlanClass[]> {
  let repoProblem: string | null = null;
  try {
    assertSafeFork(await input.github.getRepo(), input.config);
  } catch (error) {
    repoProblem = error instanceof Error ? error.message : String(error);
  }
  const rows: PublicationPlanClass[] = [];
  for (const state of input.states) {
    let remoteBranch: string | null = null;
    let pullRequest: number | null = null;
    let problem = state.blocker;
    if (repoProblem !== null) {
      problem = repoProblem;
    } else {
      try {
        remoteBranch = (await input.github.getBranchSha(state.branch)) ?? null;
        pullRequest = (await input.github.findPullRequest(state.branch))?.number ?? null;
      } catch (error) {
        problem ??= `the fork could not be read: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    rows.push({
      class: state.class,
      className: state.className,
      repository: input.config.fullName,
      branch: state.branch,
      head: state.head,
      testPath: state.testPath,
      filesChanged: await filesChanged(input, state),
      items: state.items.length,
      problem,
      remoteBranch,
      pullRequest,
    });
  }
  return rows;
}
