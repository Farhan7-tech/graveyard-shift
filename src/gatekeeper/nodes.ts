/**
 * The first steps of a class workflow: prepare, recheck at the head, reissue the certificates, and the closing step.
 *
 *   prepare -> recheck -> reissue -> publish -> sonar -> decide -> (externalize | correct ... ) -> conclude
 */
import type { JsonObject } from "../json.js";
import { showFile } from "../pipeline/git.js";
import { toJson } from "../pipeline/nodes.js";
import { loadStepOutput, runStep, type ItemContext } from "../workflow/step-runner.js";
import { planClasses } from "./plan.js";
import { recheckContent } from "./recheck.js";
import { reissueCertificates, type StageEvidence } from "./reissue.js";
import { logRevalidationPhases } from "./revalidate.js";
import { classNameOf, classStep, clip, loadItemEvidence, persist, type GatekeeperDeps } from "./state.js";
import { GatekeeperError, type ClassState } from "./types.js";
import type { VerifyVerdict } from "../contracts.js";

/** The test file at a commit of the local clone. */
export async function headContent(deps: GatekeeperDeps, commit: string, testPath: string): Promise<string> {
  const content = await showFile(deps.settings.targetRepo, deps.settings.hooksDir, commit, testPath);
  if (content === null) throw new GatekeeperError(`${testPath} does not exist at ${commit}.`);
  return content;
}

export async function prepareNode(ctx: ItemContext, deps: GatekeeperDeps): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "prepare" }, async () => {
    const className = classNameOf(ctx);
    const s = deps.settings;
    const plans = await planClasses({ store: deps.store, campaign: deps.campaign, repo: s.targetRepo, hooksDir: s.hooksDir, base: s.target.baseCommit });
    const plan = plans.find((p) => p.className === className);
    if (plan === undefined) throw new Error(`The ledger holds no accepted test of ${className}.`);
    const state: ClassState = {
      className,
      class: plan.simple,
      testPath: plan.testPath,
      branch: plan.branch,
      base: plan.base,
      head: plan.head,
      items: plan.itemIds,
      pr: null,
      sonar: { status: "PENDING", analysisDate: null, url: null },
      correctionRounds: 0,
      blocker: plan.problem === null ? null : clip(plan.problem),
      certificates: [],
    };
    persist(ctx, deps, state);
    ctx.log.append("gatekeeper.planned", { class: plan.simple, head: plan.head, branch: plan.branch, items: plan.itemIds.length, problem: plan.problem }, ctx.item.id);
    return toJson({ next: plan.problem === null ? "recheck" : "conclude", state });
  });
  return result.output;
}

/** All accepted tests of the class together at the head: original runs, full suite and PIT attribution. */
export function recheckNode(ctx: ItemContext, deps: GatekeeperDeps): Promise<JsonObject> {
  return classStep(ctx, deps, "recheck", async (prev) => {
    const content = await headContent(deps, prev.head, prev.testPath);
    const last = loadItemEvidence(ctx, prev.items.at(-1) ?? "");
    const checked = await recheckContent(ctx, deps, { state: prev, content, sessionId: last.candidate.tirionSessionId, round: 1 }, "recheck at the class head");
    return { next: "reissue", state: prev, extra: { verdict: toJson(checked.verdict) } };
  });
}

async function evidenceFor(ctx: ItemContext, deps: GatekeeperDeps, prev: ClassState, stage: 1 | 2): Promise<StageEvidence> {
  const content = await headContent(deps, prev.head, prev.testPath);
  if (stage === 1) {
    const last = loadItemEvidence(ctx, prev.items.at(-1) ?? "");
    return { verdict: loadStepOutput(ctx, "recheck")["verdict"] as unknown as VerifyVerdict, round: 1, audit: last.audit, content };
  }
  return {
    verdict: loadStepOutput(ctx, "correct")["verdict"] as unknown as VerifyVerdict,
    round: 2,
    audit: loadStepOutput(ctx, "accept_fix")["audit"] as unknown as StageEvidence["audit"],
    content,
  };
}

export function reissueNode(ctx: ItemContext, deps: GatekeeperDeps, stage: 1 | 2): Promise<JsonObject> {
  return classStep(ctx, deps, stage === 1 ? "reissue" : "reissue_fix", async (prev) => {
    const certificates = await reissueCertificates(ctx, deps, prev, await evidenceFor(ctx, deps, prev, stage));
    if (stage === 1 && deps.revalidate?.classes.has(prev.className) === true) {
      // Publication is disabled: the class ends here with the reissued (provisional) certificates and no blocker.
      logRevalidationPhases(ctx);
      ctx.log.append(
        "gatekeeper.revalidated",
        { class: prev.className, head: prev.head, certificates: certificates.filter((c) => c.final).map((c) => c.id), publication: "not performed" },
        ctx.item.id,
      );
      return { next: "conclude", state: { ...prev, certificates, blocker: null, revalidated: { at: deps.now().toISOString(), publication: "not performed" } } };
    }
    return { next: stage === 1 ? "publish" : "publish_fix", state: { ...prev, certificates } };
  });
}

/** The last step: nothing more to do; the state (ready or blocked) is already on record. */
export function concludeNode(ctx: ItemContext, deps: GatekeeperDeps): Promise<JsonObject> {
  return classStep(ctx, deps, "conclude", (prev) => {
    ctx.log.append("gatekeeper.class_done", { class: prev.class, head: prev.head, blocker: prev.blocker, sonar: prev.sonar.status }, ctx.item.id);
    return Promise.resolve({ next: "output", state: prev });
  });
}
