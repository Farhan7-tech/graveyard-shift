/**
 * Publishing a class head to the fork: the branch and ONE draft pull request.
 *
 * Every external action is reconciled first (the branch's SHA on the fork, an existing pull request for the head
 * branch) and recorded as an effect: intended before, confirmed after. A run that died between the push and the pull
 * request finds the branch at the head and the pull request missing, and only creates the pull request; a run that
 * died after creating it finds it and reuses it. The base is always the fork's default branch, and nothing is forced.
 */
import { basename } from "node:path";
import type { JsonObject } from "../json.js";
import type { ItemContext } from "../workflow/step-runner.js";
import { assertSafeFork, type PullRequestInfo } from "./github.js";
import { ensureLocalBranch } from "./local-branch.js";
import { prBody, prTitle, verifiedKillKeys, type PrCertificate } from "./pr-body.js";
import { readCertificateFile } from "./reissue.js";
import { MAX_PUBLISH_ATTEMPTS, RetryablePublicationError, recordPublishFailure, resetPublishFailures, retryableReason } from "./retry.js";
import { blocked, classStep, clip, persist, type Advance, type GatekeeperDeps } from "./state.js";
import { GatekeeperError, type ClassState, type PullRequestRef } from "./types.js";

/** The certificates at the head, read from disk. */
export function finalCertificates(ctx: ItemContext, state: ClassState): PrCertificate[] {
  return state.certificates
    .filter((c) => c.final)
    .map((c) => ({ name: basename(c.dir), document: readCertificateFile(ctx.stateDir, c.dir) }));
}

function intend(ctx: ItemContext, key: string, kind: string, fields: Record<string, string>): void {
  ctx.ledger.recordEffectIntended(ctx.fence, key, kind);
  ctx.log.append("effect.intended", { kind, ...fields }, ctx.item.id);
}

function confirm(ctx: ItemContext, key: string, kind: string, reference: string, action: "created" | "reused"): void {
  ctx.log.append(action === "created" ? "effect.created" : "effect.reused", { kind, reference }, ctx.item.id);
  ctx.ledger.confirmEffect(ctx.fence, key, reference);
  ctx.log.append("effect.confirmed", { kind, reference }, ctx.item.id);
}

/** Makes the fork's branch point at the head: created, fast-forwarded, or already there. Never forced. */
async function ensureBranch(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState): Promise<void> {
  const key = `github-push:${deps.config.fullName}:${state.branch}@${state.head}`;
  intend(ctx, key, "github-push", { branch: state.branch, head: state.head });
  const remote = await deps.github.getBranchSha(state.branch);
  if (remote === state.head) {
    confirm(ctx, key, "github-push", `${state.branch}@${state.head}`, "reused");
    return;
  }
  if (remote !== undefined && !(await deps.publisher.isAncestor(remote, state.head))) {
    throw new GatekeeperError(`${state.branch} on the fork is at ${remote}, which is not an ancestor of the class head ${state.head}; refusing to force-push.`);
  }
  await deps.publisher.push(state.branch, state.head);
  const after = await deps.github.getBranchSha(state.branch);
  if (after !== state.head) throw new Error(`After the push, ${state.branch} on the fork is at ${after ?? "nothing"}, not at ${state.head}.`);
  confirm(ctx, key, "github-push", `${state.branch}@${state.head}`, "created");
}

function checkPullRequest(pr: PullRequestInfo, deps: GatekeeperDeps): void {
  if (pr.baseRepo.toLowerCase() !== deps.config.fullName.toLowerCase() || pr.baseRef !== deps.config.defaultBranch) {
    throw new GatekeeperError(`Pull request #${pr.number} targets ${pr.baseRepo}:${pr.baseRef}, not ${deps.config.fullName}:${deps.config.defaultBranch}.`);
  }
  if (pr.state !== "open") {
    throw new GatekeeperError(`Pull request #${pr.number} for the branch is ${pr.merged ? "merged" : "closed"}; it is not reopened and no second one is opened.`);
  }
}

function ref(pr: PullRequestInfo): PullRequestRef {
  return { number: pr.number, url: pr.url };
}

/** Opens the one draft pull request of the branch, or updates the existing one's title and body. */
async function ensurePullRequest(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState): Promise<PullRequestRef> {
  const certificates = finalCertificates(ctx, state);
  const title = prTitle(state.class, verifiedKillKeys(certificates).length);
  const body = prBody({ className: state.className, head: state.head, certificates });
  const key = `github-pr:${deps.config.fullName}:${state.branch}`;
  const existing = await deps.github.findPullRequest(state.branch);
  if (existing === undefined) {
    intend(ctx, key, "github-pr", { branch: state.branch });
    const created = await deps.github.createDraftPullRequest({ title, body, branch: state.branch, base: deps.config.defaultBranch });
    checkPullRequest(created, deps);
    confirm(ctx, key, "github-pr", `#${created.number}`, "created");
    return ref(created);
  }
  checkPullRequest(existing, deps);
  if (ctx.ledger.getEffect(key)?.status !== "confirmed") {
    intend(ctx, key, "github-pr", { branch: state.branch });
    confirm(ctx, key, "github-pr", `#${existing.number}`, "reused");
  }
  if (existing.title === title && existing.body === body) return ref(existing);
  const updateKey = `github-pr-update:${deps.config.fullName}#${existing.number}@${state.head}`;
  intend(ctx, updateKey, "github-pr-update", { number: String(existing.number), head: state.head });
  const updated = await deps.github.updatePullRequest(existing.number, { title, body });
  confirm(ctx, updateKey, "github-pr-update", `#${updated.number}@${state.head}`, "created");
  return ref(updated);
}

/**
 * A retryable failure (a token without write access, the network, a timeout, HTTP 5xx) fails the step and so the item:
 * the reason is recorded in the class state and the next run repeats the publication after reconciling. After
 * MAX_PUBLISH_ATTEMPTS such failures the class ends with a blocker that says so.
 */
function retryOrBlock(ctx: ItemContext, deps: GatekeeperDeps, prev: ClassState, step: string, reason: string): Advance {
  const failures = recordPublishFailure(ctx.stateDir, prev.className, clip(reason), deps.now());
  ctx.log.append("gatekeeper.publish_failed", { step, attempt: failures, max: MAX_PUBLISH_ATTEMPTS, reason: clip(reason) }, ctx.item.id);
  if (failures >= MAX_PUBLISH_ATTEMPTS) {
    return blocked(prev, `Publication failed ${failures} times and is not retried automatically (use --retry-class ${prev.className} once the cause is fixed). Last error: ${reason}`);
  }
  const state: ClassState = { ...prev, blocker: clip(`Publication attempt ${failures} of ${MAX_PUBLISH_ATTEMPTS} failed; the next run retries it. ${reason}`) };
  persist(ctx, deps, state);
  throw new RetryablePublicationError(state.blocker ?? reason);
}

export function publishNode(ctx: ItemContext, deps: GatekeeperDeps, stage: 1 | 2): Promise<JsonObject> {
  const step = stage === 1 ? "publish" : "publish_fix";
  return classStep(ctx, deps, step, async (prev) => {
    try {
      assertSafeFork(await deps.github.getRepo(), deps.config);
      // Stage 1 creates the local branch; after a correction the step that made the new head has already moved it.
      await ensureLocalBranch(ctx, deps, prev, prev.head, null);
      await ensureBranch(ctx, deps, prev);
      const pr = await ensurePullRequest(ctx, deps, prev);
      resetPublishFailures(ctx.stateDir, prev.className);
      return { next: stage === 1 ? "sonar" : "sonar_fix", state: { ...prev, pr } };
    } catch (error) {
      const reason = retryableReason(error);
      if (reason === undefined) throw error;
      return retryOrBlock(ctx, deps, prev, step, reason);
    }
  });
}
