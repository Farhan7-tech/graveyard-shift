/**
 * The tool nodes of the crew's item workflow, except certification.
 *
 *   scout -> (triage: model) -> accept_brief -> write_verify -> (audit: model) -> accept_audit -> certify -> record
 *
 * Each decision node returns `{ next, terminal? }`. A terminal disposition routes straight to `record` through an
 * Omega conditional edge, so no later paid node runs; the routing is logged as "route.chosen".
 */
import type { Cluster, SourceDoc, TestBrief, VerifyVerdict, Candidate, CostRecord, AuditVerdict } from "../contracts.js";
import { isRecord, type JsonObject } from "../json.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import { join } from "node:path";
import {
  assertModelSeparation,
  failClosedVerdict,
  finishAudit,
  modelKey,
  renderAuditorInput,
  validateAuditorInput,
  type AuditorInput,
} from "../agents/auditor.js";
import { isAgentCallFailure } from "../agents/claude-cli-provider.js";
import { AgentRunError, runAgentOnce } from "../agents/run-agent.js";
import { correctionSpec, renderTriagerInput, renderTriagerPacket, settleTriage, TriagerCallError } from "../agents/triager.js";
import { extractAssertions, testClassFqn } from "../verify/candidate-policy.js";
import { isNewTestName } from "../verify/verifier.js";
import { loadStepOutput, runStep, type ItemContext } from "../workflow/step-runner.js";
import type { ClusterPayload, CrewDeps, Terminal } from "./context.js";
import { extractMethodSource } from "./method-source.js";
import { nonKillingTests } from "./minimal-tests.js";
import { showFile } from "./git.js";
import type { ItemDisposition } from "./outcomes.js";
import { tryLoad } from "./staleness.js";
import { verificationRules, verifyRound } from "./verify-step.js";
import { runWriterRound, type WriterRoundOutput } from "./writer-step.js";

/** The failure is not the candidate's fault: the item is recorded as an infrastructure error and fails, to be retried. */
export class InfrastructureError extends Error {
  override readonly name = "InfrastructureError";
}

export function toJson<T>(value: T): JsonObject {
  return structuredClone(value) as unknown as JsonObject;
}

export function payloadOf(ctx: ItemContext): ClusterPayload {
  const payload = ctx.item.payload;
  if (!isRecord(payload) || payload["kind"] !== "cluster" || !isRecord(payload["cluster"])) {
    throw new Error(`Work item ${ctx.item.key} has no cluster payload.`);
  }
  return payload as unknown as ClusterPayload;
}

export { tryLoad };

function route(ctx: ItemContext, from: string, to: string, reason: string): void {
  ctx.log.append("route.chosen", { from, to, reason }, ctx.item.id);
}

function terminalOf(value: JsonObject | undefined): Terminal | undefined {
  const t = value?.["terminal"];
  return isRecord(t) ? (t as unknown as Terminal) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------------------------

export function recordDisposition(
  ctx: ItemContext,
  deps: CrewDeps,
  cluster: Cluster,
  disposition: ItemDisposition,
  reasons: readonly string[],
  rounds: number,
  commit: string | null,
): void {
  const stageSeconds = deps.store.stageSeconds(ctx.item.id);
  const seconds = Object.values(stageSeconds).reduce((a, b) => a + b, 0);
  const started = ctx.ledger.listAttempts(ctx.item.id)[0]?.startedAt ?? null;
  deps.store.recordItem(ctx.item.campaignId, {
    itemId: ctx.item.id,
    clusterId: cluster.id,
    className: cluster.className,
    disposition,
    reasons,
    rounds,
    commit,
    startedAt: started,
    finishedAt: deps.now().toISOString(),
    seconds,
    costs: deps.store.costsOfItem(ctx.item.id),
  });
  ctx.log.append("item.disposition", { disposition, reasons: [...reasons], rounds, commit, seconds }, ctx.item.id);
}

/** Records an infrastructure error for the item and stops the workflow so the next run retries it. */
export function failInfrastructure(ctx: ItemContext, deps: CrewDeps, cluster: Cluster, reason: string, rounds: number): never {
  recordDisposition(ctx, deps, cluster, "infrastructure_error", [reason], rounds, null);
  throw new InfrastructureError(reason);
}

// ---------------------------------------------------------------------------------------------
// scout
// ---------------------------------------------------------------------------------------------

export async function scoutNode(ctx: ItemContext, deps: CrewDeps): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "scout" }, async () => {
    const { cluster } = payloadOf(ctx);
    const killed = deps.store.killedKeys(ctx.item.campaignId);
    const removed = cluster.mutations.filter((m) => killed.has(m.key)).map((m) => m.key);
    const remaining = cluster.mutations.filter((m) => !killed.has(m.key));
    ctx.log.append(
      "scout.selected",
      { cluster: cluster.id, class: cluster.className, method: cluster.method, mutations: remaining.length, already_killed: removed.length },
      ctx.item.id,
    );
    if (remaining.length === 0) {
      route(ctx, "scout", "record", "every mutation of the cluster was already killed by an accepted test; no paid call is made");
      return toJson({
        next: "record",
        cluster,
        removed,
        prompt: "",
        terminal: { disposition: "already_killed", reasons: ["every mutation was already killed by earlier accepted tests of this campaign"] },
      });
    }
    const pruned: Cluster = { ...cluster, mutations: remaining };
    const docs = await deps.corpus(cluster.className);
    const impl = docs.find((d) => d.kind === "implementation");
    if (impl === undefined) throw new Error(`The corpus of ${cluster.className} has no implementation source.`);
    const methodSource = extractMethodSource(impl.text, cluster.method, cluster.className, remaining.map((m) => m.line));
    route(ctx, "scout", "triage", `${remaining.length} mutation(s) left to triage`);
    const prompt = deps.settings.triagerTools ? renderTriagerInput(pruned, methodSource) : renderTriagerPacket({ cluster: pruned, methodSource, docs });
    return toJson({ next: "triage", cluster: pruned, removed, prompt, terminal: null });
  });
  return result.output;
}

// ---------------------------------------------------------------------------------------------
// accept_brief
// ---------------------------------------------------------------------------------------------

/**
 * The one correction call of the Triager: the same provider and cost caps, no tool. A failure that belongs to the
 * agent's call is reported as a TriagerCallError; any other error (a spent budget, a lost lease) propagates.
 */
async function correctionCall(ctx: ItemContext, deps: CrewDeps, input: string): Promise<string> {
  const model = deps.settings.triagerModel;
  try {
    const answer = await runAgentOnce({
      provider: deps.providers(ctx.item.id).triager,
      spec: correctionSpec(model, deps.settings.triagerTools),
      tools: [],
      input,
      item: ctx.item.id,
      maxModelCalls: 1,
    });
    return answer.content;
  } catch (error) {
    const cause = error instanceof AgentRunError ? error.cause : error;
    if (error instanceof AgentRunError && (error.reason === "output" || isAgentCallFailure(cause))) {
      throw new TriagerCallError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function acceptBriefNode(ctx: ItemContext, deps: CrewDeps, input: JsonObject): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "accept_brief" }, async () => {
    const scout = loadStepOutput(ctx, "scout");
    const cluster = scout["cluster"] as unknown as Cluster;
    const docs = await deps.corpus(cluster.className);
    const settled = await settleTriage({
      content: input["content"],
      prompt: typeof scout["prompt"] === "string" ? scout["prompt"] : "",
      cluster,
      docs,
      labelled: !deps.settings.triagerTools,
      correct: (text) => correctionCall(ctx, deps, text),
      onCorrection: (problems) => ctx.log.append("triage.correction", { problems: [...problems] }, ctx.item.id),
    });
    if (settled.kind === "failed") {
      ctx.log.append("triage.failed", { reasons: settled.reasons }, ctx.item.id);
      route(ctx, "accept_brief", "record", "the Triager failed (an agent failure, not a deferral); no Writer is started");
      return toJson({ next: "record", brief: null, warnings: [], terminal: { disposition: "agent_failure", reasons: settled.reasons } });
    }
    const { brief, warnings } = settled.answer;
    for (const a of brief.mutationAssessments) {
      if (a.assessment === "likely_equivalent") deps.store.markSuspectedEquivalent(ctx.item.campaignId, a.key, a.reason);
    }
    ctx.log.append(
      "triage.completed",
      {
        decision: brief.decision,
        defer_reason: brief.deferReason,
        assessments: brief.mutationAssessments.map((a) => ({ key: a.key, assessment: a.assessment, reason: a.reason })),
        warnings,
      },
      ctx.item.id,
    );
    if (brief.decision === "defer") {
      route(ctx, "accept_brief", "record", "the Triager deferred: no documented contract supports a test");
      return toJson({
        next: "record",
        brief,
        warnings,
        terminal: { disposition: "deferred", reasons: [brief.deferReason ?? "deferred by the Triager"] },
      });
    }
    route(ctx, "accept_brief", "write_verify", "a documented contract supports a test");
    return toJson({ next: "write_verify", brief, warnings, terminal: null });
  });
  return result.output;
}

// ---------------------------------------------------------------------------------------------
// write_verify
// ---------------------------------------------------------------------------------------------

/** The Auditor's input, built only from the candidate and the sources. */
export function buildAuditorInput(candidateContent: string, docs: readonly SourceDoc[]): AuditorInput {
  const impl = docs.find((d) => d.kind === "implementation");
  if (impl === undefined) throw new Error("The corpus has no implementation source.");
  return {
    candidateContent,
    assertions: extractAssertions(candidateContent),
    classSource: impl,
    javadoc: docs.find((d) => d.kind === "javadoc") ?? null,
    sourceComments: docs.find((d) => d.kind === "source-comment") ?? null,
    references: docs.filter((d) => d.kind === "specification"),
    existingTests: docs.filter((d) => d.kind === "established-test"),
  };
}

/** Logs the verdict and returns the new test methods that killed nothing new (only a passing verdict has any). */
function logVerdict(ctx: ItemContext, deps: CrewDeps, round: number, verdict: VerifyVerdict, candidate: Candidate): string[] {
  const testClass = testClassFqn(candidate.testPath) ?? candidate.testClassName;
  const nonKilling = verdict.passed ? nonKillingTests(candidate, verdict, testClass) : [];
  for (const r of verificationRules(verdict)) {
    ctx.log.append("verify.rule", { rule: r.rule, passed: r.passed, detail: r.detail }, ctx.item.id);
  }
  for (const o of verdict.mutations) {
    const m = deps.baselineMutations.find((b) => b.key === o.key);
    ctx.log.append(
      "mutation.result",
      {
        key: o.key.slice(0, 10),
        class: m?.mutatedClass ?? "?",
        line: m?.lineNumber ?? 0,
        mutator: (m?.mutator ?? "?").slice((m?.mutator ?? "").lastIndexOf(".") + 1),
        before: o.before,
        after: o.after,
        killed_by_new_test: o.killedByNewTest,
      },
      ctx.item.id,
    );
  }
  ctx.log.append(
    "verify.verdict",
    { round, passed: verdict.passed, stage: verdict.stage, reasons: verdict.reasons.map((r) => r.slice(0, 300)), nonKillingTests: nonKilling },
    ctx.item.id,
  );
  return nonKilling;
}

interface AuditPreparation {
  readonly prompt: string | null;
  readonly terminal: Terminal | null;
}

function prepareAudit(deps: CrewDeps, candidate: Candidate, writerCost: CostRecord | null, docs: readonly SourceDoc[]): AuditPreparation {
  const input = buildAuditorInput(candidate.content, docs);
  if (input.assertions.length === 0) {
    return { prompt: null, terminal: { disposition: "uncertain", reasons: ["the candidate has no assertion the Auditor could check"] } };
  }
  const writerModel = writerCost?.configuredModel ?? "unknown";
  const served = writerCost?.servedModels ?? [];
  if (writerModel === "unknown" && served.length === 0) {
    return { prompt: null, terminal: { disposition: "uncertain", reasons: ["the Writer's model is unknown, so the Auditor's independence cannot be shown"] } };
  }
  try {
    assertModelSeparation(deps.settings.auditorModel, writerModel, served);
  } catch (error) {
    return { prompt: null, terminal: { disposition: "uncertain", reasons: [error instanceof Error ? error.message : String(error)] } };
  }
  validateAuditorInput(input);
  return { prompt: renderAuditorInput(input, candidate.contentSha256), terminal: null };
}

async function previousTest(ctx: ItemContext, deps: CrewDeps, className: string): Promise<string | null> {
  const previous = deps.store.lastAcceptedForClass(ctx.item.campaignId, className, ctx.item.id);
  if (previous === undefined) return null;
  return showFile(deps.settings.targetRepo, deps.settings.hooksDir, previous.commit, previous.testPath);
}

/** What one Writer round and its verification came to: a rejected round to retry, or the verified candidate's output. */
type RoundOutcome =
  | { readonly kind: "rejected"; readonly reasons: string[]; readonly feedback: string[] }
  | { readonly kind: "verified"; readonly output: JsonObject };

interface RoundInputs {
  readonly cluster: Cluster;
  readonly brief: TestBrief;
  readonly docs: readonly SourceDoc[];
  readonly previousContent: string | null;
  readonly feedback: readonly string[];
  readonly writerCosts: CostRecord[];
}

function writerFailureKind(w: WriterRoundOutput): string {
  return w.kind ?? "failed";
}

function writerFailureReason(w: WriterRoundOutput): string {
  return w.reason ?? "";
}

/** Routes a verified candidate to the audit (or straight to record) and builds the step output. */
interface VerifiedRound {
  readonly verdict: VerifyVerdict;
  readonly nonKilling: string[];
  readonly docs: readonly SourceDoc[];
  readonly writerCosts: CostRecord[];
}

function verifiedOutput(
  ctx: ItemContext,
  deps: CrewDeps,
  round: number,
  w: WriterRoundOutput & { readonly candidate: Candidate },
  verified: VerifiedRound,
): JsonObject {
  const { verdict, nonKilling, docs, writerCosts } = verified;
  const audit = prepareAudit(deps, w.candidate, w.cost, docs);
  const next = audit.terminal === null ? "audit" : "record";
  const why = audit.terminal === null ? `round ${round} verified; the Auditor checks the assertions` : "the audit cannot run";
  route(ctx, "write_verify", next, why);
  return toJson({
    next,
    rounds: round,
    candidate: w.candidate,
    verdict,
    nonKillingTests: nonKilling,
    auditPrompt: audit.prompt ?? "",
    writerCosts,
    writerModel: w.cost?.configuredModel ?? "unknown",
    writerServedModels: w.cost === null ? [] : [...w.cost.servedModels],
    terminal: audit.terminal,
  });
}

/** Most reasons of one round that go back to the Writer; the first ones are the most telling. */
const MAX_FEEDBACK_REASONS_PER_ROUND = 4;

/**
 * One round's rejection reasons, each labelled with the round and the stage that rejected it. Later rounds receive the
 * labelled reasons of every earlier round in order, so a problem fixed in round 1 is not reintroduced in round 3.
 */
export function roundFeedback(round: number, stage: string, reasons: readonly string[]): string[] {
  return reasons.slice(0, MAX_FEEDBACK_REASONS_PER_ROUND).map((reason) => `Round ${round} (${stage}): ${reason}`);
}

async function attemptRound(ctx: ItemContext, deps: CrewDeps, round: number, inputs: RoundInputs): Promise<RoundOutcome> {
  const { cluster, brief, docs, previousContent, feedback, writerCosts } = inputs;
  const written = await runWriterRound(ctx, deps, { round, cluster, brief, previousContent, feedback });
  const w = written.output;
  if (w.cost !== null) writerCosts.push(w.cost);
  if (w.infrastructure) failInfrastructure(ctx, deps, cluster, `writer round ${round}: ${writerFailureKind(w)}: ${writerFailureReason(w)}`, round);
  if (!w.ok || w.candidate === null) {
    return {
      kind: "rejected",
      reasons: [`round ${round}: the Writer produced no usable test (${writerFailureKind(w)}): ${writerFailureReason(w)}`],
      feedback: roundFeedback(round, "writer", [w.reason ?? "the Writer produced no usable test"]),
    };
  }
  const verified = await verifyRound(ctx, deps, { round, candidate: w.candidate, cluster });
  if (verified.kind === "infrastructure") {
    failInfrastructure(ctx, deps, cluster, `verification ${verified.stage}: ${verified.reason}: ${verified.message}`, round);
  }
  const verdict = verified.verdict;
  const nonKilling = logVerdict(ctx, deps, round, verdict, w.candidate);
  if (!verdict.passed) {
    return { kind: "rejected", reasons: verdict.reasons.map((r) => `round ${round} (${verdict.stage}): ${r}`), feedback: roundFeedback(round, verdict.stage, verdict.reasons) };
  }
  return { kind: "verified", output: verifiedOutput(ctx, deps, round, { ...w, candidate: w.candidate }, { verdict, nonKilling, docs, writerCosts }) };
}

export async function writeVerifyNode(ctx: ItemContext, deps: CrewDeps): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "write_verify" }, async () => {
    const cluster = loadStepOutput(ctx, "scout")["cluster"] as unknown as Cluster;
    const brief = loadStepOutput(ctx, "accept_brief")["brief"] as unknown as TestBrief;
    const docs = await deps.corpus(cluster.className);
    const previousContent = await previousTest(ctx, deps, cluster.className);
    const writerCosts: CostRecord[] = [];
    let feedback: string[] = [];
    let lastReasons: string[] = ["no round ran"];
    for (let round = 1; round <= deps.settings.maxRounds; round += 1) {
      const outcome = await attemptRound(ctx, deps, round, { cluster, brief, docs, previousContent, feedback, writerCosts });
      if (outcome.kind === "verified") return outcome.output;
      lastReasons = outcome.reasons;
      feedback = [...feedback, ...outcome.feedback];
    }
    route(ctx, "write_verify", "record", `${deps.settings.maxRounds} round(s) failed`);
    return toJson({
      next: "record",
      rounds: deps.settings.maxRounds,
      candidate: null,
      verdict: null,
      auditPrompt: "",
      writerCosts,
      writerModel: "unknown",
      writerServedModels: [],
      terminal: { disposition: "rejected", reasons: lastReasons },
    });
  });
  return result.output;
}

// ---------------------------------------------------------------------------------------------
// accept_audit
// ---------------------------------------------------------------------------------------------

const DISPOSITION_OF: Record<AuditVerdict["overall"], ItemDisposition> = {
  SUPPORTED: "accepted",
  UNSUPPORTED: "held_unsupported",
  CONTRADICTS: "suspected_bug",
  UNCERTAIN: "uncertain",
};

function sourceSummary(quotes: AuditVerdict["assertions"][number]["quotes"]): string {
  if (quotes.length === 0) return "no quote";
  return quotes.map((q) => `${q.sourceId} [${q.sourceKind}]${q.verified ? "" : " NOT FOUND"}`).join(", ");
}

export async function acceptAuditNode(ctx: ItemContext, deps: CrewDeps, input: JsonObject): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "accept_audit" }, async () => {
    const wv = loadStepOutput(ctx, "write_verify");
    const candidate = wv["candidate"] as unknown as Candidate;
    const cluster = loadStepOutput(ctx, "scout")["cluster"] as unknown as Cluster;
    const docs = await deps.corpus(cluster.className);
    const auditInput = buildAuditorInput(candidate.content, docs);
    const model = deps.settings.auditorModel;
    const writerModel = wv["writerModel"];
    const writerModels = [typeof writerModel === "string" ? writerModel : "unknown", ...(wv["writerServedModels"] as string[])];
    const served = deps.store.servedModels(ctx.item.id, "auditor");
    const clash = served.find((m) => writerModels.some((w) => modelKey(w) === modelKey(m)));
    let verdict: AuditVerdict;
    if (typeof input["content"] !== "string") {
      verdict = failClosedVerdict(auditInput, model, "The Auditor returned no answer text.");
    } else if (clash !== undefined) {
      verdict = failClosedVerdict(auditInput, model, `The call was served by ${clash}, a model the Writer used; the audit is not independent.`);
    } else {
      verdict = finishAudit(auditInput, model, input["content"], validateAuditorInput(auditInput));
    }
    for (const a of verdict.assertions) {
      ctx.log.append("audit.assertion", { id: a.assertionId, line: a.line, disposition: a.disposition, source: sourceSummary(a.quotes) }, ctx.item.id);
    }
    ctx.log.append("audit.completed", { overall: verdict.overall, fail_closed_reason: verdict.failClosedReason, model, label: verdict.label }, ctx.item.id);
    writeJsonAtomic(join(ctx.stateDir, "artifacts", ctx.item.id, "audit.json"), verdict);
    const disposition = DISPOSITION_OF[verdict.overall];
    if (disposition === "accepted") {
      route(ctx, "accept_audit", "certify", "every assertion is SUPPORTED");
      return toJson({ next: "certify", audit: verdict, terminal: null });
    }
    route(ctx, "accept_audit", "record", `audit overall ${verdict.overall}`);
    const reasons = verdict.assertions.filter((a) => a.disposition !== "SUPPORTED").map((a) => `${a.assertionId} line ${a.line} ${a.disposition}: ${a.explanation}`);
    return toJson({
      next: "record",
      audit: verdict,
      terminal: { disposition, reasons: reasons.length === 0 ? [verdict.failClosedReason ?? `audit ${verdict.overall}`] : reasons },
    });
  });
  return result.output;
}

// ---------------------------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------------------------

function newKillTests(verdict: VerifyVerdict, key: string, testClass: string): string {
  const outcome = verdict.mutations.find((m) => m.key === key);
  const tests = (outcome?.killingTests ?? []).filter((t) => isNewTestName(t, testClass));
  return tests.length === 0 ? testClass : tests.join("|");
}

export async function recordNode(ctx: ItemContext, deps: CrewDeps): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "record" }, async () => {
    const scout = loadStepOutput(ctx, "scout");
    const cluster = scout["cluster"] as unknown as Cluster;
    const steps = ["scout", "accept_brief", "write_verify", "accept_audit"].map((s) => tryLoad(ctx, s));
    const terminal = steps.map(terminalOf).find((t) => t !== undefined);
    const wv = steps[2];
    const certify = tryLoad(ctx, "certify");
    const rounds = typeof wv?.["rounds"] === "number" ? wv["rounds"] : 0;
    const certifiedCommit = certify?.["commit"];
    if (terminal === undefined && typeof certifiedCommit === "string") {
      return acceptedRecord(ctx, deps, cluster, wv as JsonObject, certifiedCommit, rounds);
    }
    const final: Terminal = terminal ?? terminalOf(certify) ?? { disposition: "uncertain", reasons: ["the workflow ended without a decision"] };
    deps.store.transaction(() => {
      settleMutations(ctx, deps, cluster, final.disposition);
      recordDisposition(ctx, deps, cluster, final.disposition, final.reasons, rounds, null);
    });
    return toJson({ disposition: final.disposition, reasons: final.reasons, commit: null, killed: [] });
  });
  return result.output;
}

function settleMutations(ctx: ItemContext, deps: CrewDeps, cluster: Cluster, disposition: ItemDisposition): void {
  if (disposition === "infrastructure_error" || disposition === "already_killed" || disposition === "agent_failure") return;
  const killed = deps.store.killedKeys(ctx.item.campaignId);
  for (const m of cluster.mutations) {
    if (!killed.has(m.key)) deps.store.markUnresolved(ctx.item.campaignId, m.key);
  }
}

function acceptedRecord(ctx: ItemContext, deps: CrewDeps, cluster: Cluster, wv: JsonObject, commit: string, rounds: number): JsonObject {
  const candidate = wv["candidate"] as unknown as Candidate;
  const verdict = wv["verdict"] as unknown as VerifyVerdict;
  const testClass = testClassFqn(candidate.testPath) ?? candidate.testClassName;
  const killed: string[] = [];
  const nonKilling = wv["nonKillingTests"];
  const nonKillingList = Array.isArray(nonKilling) ? nonKilling.filter((t): t is string => typeof t === "string") : [];
  // One transaction: a crash leaves either nothing of the record or all of it, never an accepted item with no kills.
  deps.store.transaction(() => {
    for (const key of verdict.newlyKilled) {
      if (deps.store.markKilled(ctx.item.campaignId, key, ctx.item.id, newKillTests(verdict, key, testClass), commit)) killed.push(key);
    }
    deps.store.addAcceptedTest(ctx.item.campaignId, {
      itemId: ctx.item.id,
      className: cluster.className,
      commit,
      testPath: candidate.testPath,
      contentSha256: candidate.contentSha256,
    });
    if (nonKillingList.length > 0) deps.store.recordNonKillingTests(ctx.item.campaignId, ctx.item.id, nonKillingList);
    recordDisposition(ctx, deps, cluster, "accepted", [`${killed.length} mutation(s) newly killed and counted for this item`], rounds, commit);
  });
  return toJson({ disposition: "accepted", reasons: [], commit, killed });
}
