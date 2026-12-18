/**
 * The one correction round. SonarQube's actionable findings go to the existing Writer as feedback on the class's test
 * file; the verifier repeats its checks on the corrected file (original runs, full suite, PIT attribution of every
 * accepted kill), the Auditor evaluates the corrected file again, and only then is a new commit made on the head.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.js";
import {
  assertModelSeparation,
  failClosedVerdict,
  finishAudit,
  renderAuditorInput,
  validateAuditorInput,
} from "../agents/auditor.js";
import type { AuditVerdict, Cluster, CostRecord, TestBrief } from "../contracts.js";
import type { JsonObject } from "../json.js";
import { changedPaths, createTestCommit } from "../pipeline/git.js";
import { buildAuditorInput, toJson } from "../pipeline/nodes.js";
import { runWriterRound } from "../pipeline/writer-step.js";
import { listTestMethods } from "../verify/candidate-policy.js";
import { loadStepOutput, type ItemContext } from "../workflow/step-runner.js";
import { ensureLocalBranch } from "./local-branch.js";
import { headContent } from "./nodes.js";
import { classCluster, recheckContent } from "./recheck.js";
import { blocked, classStep, clip, type Advance, type GatekeeperDeps } from "./state.js";
import { GatekeeperError, type ClassState } from "./types.js";

/** What the Writer is asked: fix the findings, keep every test and every kill. */
export function correctionBrief(cluster: Cluster): TestBrief {
  return {
    clusterId: cluster.id,
    decision: "write",
    deferReason: null,
    behaviorAtRisk:
      "Correct the SonarQube findings listed under the feedback in the existing test file. Change no assertion's expected value, keep every existing test method, and keep every change below killed.",
    contract: [],
    mutationAssessments: cluster.mutations.map((m) => ({
      key: m.key,
      assessment: "distinguishable" as const,
      reason: "the existing tests kill it; it must stay killed",
    })),
    suggestedCases: [],
  };
}

function methodNames(content: string): string[] {
  return (listTestMethods(content) ?? []).map((m) => m.name);
}

/** Every test method of the head must still be there after the correction. */
function lostMethods(before: string, after: string): string[] {
  const kept = new Set(methodNames(after));
  return methodNames(before).filter((name) => !kept.has(name));
}

interface AuditPlan {
  readonly prompt: string;
}

/** The Auditor's prompt for the corrected file, after the independence rules the crew applies. */
async function auditPlan(deps: GatekeeperDeps, state: ClassState, content: string, writerCost: CostRecord | null): Promise<AuditPlan> {
  const docs = await deps.corpus(state.className);
  const input = buildAuditorInput(content, docs);
  if (input.assertions.length === 0) throw new GatekeeperError("The corrected file has no assertion the Auditor could check.");
  const writerModel = writerCost?.configuredModel ?? "unknown";
  const served = writerCost?.servedModels ?? [];
  if (writerModel === "unknown" && served.length === 0) throw new GatekeeperError("The Writer's model is unknown, so the Auditor's independence cannot be shown.");
  try {
    assertModelSeparation(deps.settings.auditorModel, writerModel, served);
  } catch (error) {
    throw new GatekeeperError(error instanceof Error ? error.message : String(error));
  }
  validateAuditorInput(input);
  return { prompt: renderAuditorInput(input, createHash("sha256").update(content, "utf8").digest("hex")) };
}

function withinBudget(deps: GatekeeperDeps): void {
  const needed = deps.settings.writerRoundUsd + deps.settings.auditCallUsd;
  const remaining = deps.costs.remainingUsd();
  if (remaining < needed) throw new GatekeeperError(`The remaining budget ${remaining.toFixed(4)} USD is below one correction round (${needed.toFixed(4)} USD).`);
}

function feedbackOf(ctx: ItemContext): string[] {
  const feedback = loadStepOutput(ctx, "decide")["feedback"];
  return Array.isArray(feedback) ? (feedback as unknown[]).filter((f): f is string => typeof f === "string") : [];
}

/** Writer round and verification of the corrected file; ends with the Auditor's prompt. */
export function correctNode(ctx: ItemContext, deps: GatekeeperDeps): Promise<JsonObject> {
  return classStep(ctx, deps, "correct", async (prev): Promise<Advance> => {
    if (prev.correctionRounds >= 1) throw new GatekeeperError("Only one correction round is allowed.");
    withinBudget(deps);
    const content = await headContent(deps, prev.head, prev.testPath);
    const cluster = classCluster(deps, prev);
    const written = (await runWriterRound(ctx, deps, { round: 1, cluster, brief: correctionBrief(cluster), previousContent: content, feedback: feedbackOf(ctx) })).output;
    if (written.infrastructure) throw new Error(`the correction round could not start: ${written.kind ?? "failed"}: ${written.reason ?? ""}`);
    const spent: ClassState = { ...prev, correctionRounds: 1 };
    const candidate = written.candidate;
    if (!written.ok || candidate === null) return blocked(spent, `the Writer produced no usable correction (${written.kind ?? "failed"}): ${written.reason ?? ""}`);
    const lost = lostMethods(content, candidate.content);
    if (lost.length > 0) return blocked(spent, `the correction removed accepted test method(s): ${lost.join(", ")}`);
    try {
      const checked = await recheckContent(ctx, deps, { state: prev, content: candidate.content, sessionId: candidate.tirionSessionId, round: 2 }, "recheck after the correction");
      const plan = await auditPlan(deps, prev, candidate.content, written.cost);
      return {
        next: "audit",
        state: spent,
        extra: {
          verdict: toJson(checked.verdict),
          auditPrompt: plan.prompt,
          content: candidate.content,
          writerModel: written.cost?.configuredModel ?? "unknown",
          writerServedModels: written.cost === null ? [] : [...written.cost.servedModels],
        },
      };
    } catch (error) {
      if (error instanceof GatekeeperError) return blocked(spent, error.message);
      throw error;
    }
  });
}

/** Turns the Auditor's answer into a verdict, in the same way the crew does for an accepted item. */
async function verdictOf(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState, content: string, answer: JsonObject): Promise<AuditVerdict> {
  const input = buildAuditorInput(content, await deps.corpus(state.className));
  const model = deps.settings.auditorModel;
  const correct = loadStepOutput(ctx, "correct");
  const writerModels = [typeof correct["writerModel"] === "string" ? correct["writerModel"] : "unknown", ...((correct["writerServedModels"] as string[] | undefined) ?? [])];
  const clash = deps.store.servedModels(ctx.item.id, "auditor").find((m) => writerModels.some((w) => w.toLowerCase() === m.toLowerCase()));
  if (typeof answer["content"] !== "string") return failClosedVerdict(input, model, "The Auditor returned no answer text.");
  if (clash !== undefined) return failClosedVerdict(input, model, `The call was served by ${clash}, a model the Writer used; the audit is not independent.`);
  return finishAudit(input, model, answer["content"], validateAuditorInput(input));
}

/** After the Auditor: a supported correction becomes a new commit on the class head. */
export function acceptFixNode(ctx: ItemContext, deps: GatekeeperDeps, input: JsonObject): Promise<JsonObject> {
  return classStep(ctx, deps, "accept_fix", async (prev): Promise<Advance> => {
    const corrected = loadStepOutput(ctx, "correct")["content"];
    const content = typeof corrected === "string" ? corrected : "";
    const verdict = await verdictOf(ctx, deps, prev, content, input);
    writeJsonAtomic(join(ctx.stateDir, "artifacts", ctx.item.id, "audit-fix.json"), verdict);
    ctx.log.append("audit.completed", { overall: verdict.overall, fail_closed_reason: verdict.failClosedReason, model: verdict.model, label: verdict.label, stage: "correction" }, ctx.item.id);
    if (verdict.overall !== "SUPPORTED") {
      const why = verdict.failClosedReason ?? verdict.assertions.filter((a) => a.disposition !== "SUPPORTED").map((a) => `${a.assertionId} ${a.disposition}`).join(", ");
      return blocked(prev, `the re-audit of the corrected file is ${verdict.overall} (${clip(why, 300)}); the batch is held`);
    }
    const s = deps.settings;
    const made = await createTestCommit({
      repo: s.targetRepo,
      hooksDir: s.hooksDir,
      scratchDir: join(ctx.stateDir, "tmp-index", ctx.item.id),
      baseCommit: s.target.baseCommit,
      parentCommit: prev.head,
      testPath: prev.testPath,
      content,
    });
    const changed = await changedPaths(s.targetRepo, s.hooksDir, made.commit);
    if (changed.length !== 1 || changed[0] !== prev.testPath) throw new GatekeeperError(`The correction commit changes ${changed.join(", ")}; only ${prev.testPath} is allowed.`);
    await ensureLocalBranch(ctx, deps, prev, made.commit, prev.head);
    ctx.log.append("gatekeeper.correction_committed", { from: prev.head, head: made.commit }, ctx.item.id);
    return { next: "reissue_fix", state: { ...prev, head: made.commit }, extra: { audit: toJson(verdict) } };
  });
}
