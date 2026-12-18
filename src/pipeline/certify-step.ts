/**
 * Certification of an accepted test: the commit, its ref and the Proof-of-Kill certificate.
 *
 * The commit is made with git plumbing in the local clone (objects only, nothing checked out, nothing pushed), the
 * certificate is built from the verified evidence (it refuses anything inconsistent), and only then is the ref created
 * with the existing reconcile-before-act logic. The SonarQube state is "unavailable", so the certificate is provisional.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.js";
import type { AuditVerdict, Candidate, Cluster, CostRecord, VerifyVerdict } from "../contracts.js";
import {
  buildCertificate,
  CertificateBuildError,
  writeCertificate,
  type AdditionalKillInput,
  type BaselineEntry,
  type CertificateInput,
} from "../certificate/certificate.js";
import type { JsonObject } from "../json.js";
import type { TargetConfig } from "../pit/target.js";
import { dockerRunArgv } from "../verify/docker.js";
import { GitRepo, reconcileRef } from "../workflow/git-ref.js";
import { ParkedError } from "../workflow/item-workflow.js";
import { loadStepOutput, runStep, type ItemContext } from "../workflow/step-runner.js";
import type { CrewDeps } from "./context.js";
import { acceptedRefName, changedPaths, createTestCommit, patchBetween } from "./git.js";
import { toJson } from "./nodes.js";
import { toRef } from "./plan.js";
import { candidateStaleReason, classHead } from "./staleness.js";
import { readPhaseFile } from "./verify-step.js";

/** What reproduction needs and the certificate records, so it never has to read the local configuration (newer certificates). */
export function reproductionInputs(target: TargetConfig): Pick<CertificateInput["verifier"], "commonsTextVersion" | "commonsLang3Version" | "threads" | "targetClasses" | "targetTests"> {
  return {
    commonsTextVersion: target.commonsTextVersion,
    commonsLang3Version: target.commonsLang3Version,
    threads: target.threads,
    targetClasses: [...target.targetClasses],
    targetTests: target.targetTests,
  };
}

function baselineEntries(deps: CrewDeps, className: string): BaselineEntry[] {
  return deps.baselineMutations
    .filter((m) => m.mutatedClass === className)
    .map((m) => ({ key: m.key, status: m.status, className: m.mutatedClass, method: m.mutatedMethod, descriptor: m.methodDescription, mutator: m.mutator, line: m.lineNumber }));
}

/** Other survivors of the class (outside the cluster) that the new test killed, with their outcomes. */
function additionalKillsOf(deps: CrewDeps, verdict: VerifyVerdict, cluster: Cluster, alreadyKilled: ReadonlySet<string>): AdditionalKillInput[] {
  const clusterKeys = new Set(cluster.mutations.map((m) => m.key));
  const kills: AdditionalKillInput[] = [];
  for (const outcome of verdict.mutations) {
    // A mutation an earlier accepted test of the campaign killed is that test's, not this one's.
    if (!outcome.killedByNewTest || clusterKeys.has(outcome.key) || alreadyKilled.has(outcome.key)) continue;
    const baseline = deps.baselineMutations.find((m) => m.key === outcome.key);
    if (baseline?.mutatedClass !== cluster.className) continue;
    kills.push({ ref: toRef(baseline), outcome });
  }
  return kills;
}

/** The verdict as the certificate states it: the cluster's own mutations only (other kills are recorded by the store). */
function clusterVerdict(verdict: VerifyVerdict, cluster: Cluster): VerifyVerdict {
  const keys = new Set(cluster.mutations.map((m) => m.key));
  return { ...verdict, mutations: verdict.mutations.filter((m) => keys.has(m.key)), newlyKilled: verdict.newlyKilled.filter((k) => keys.has(k)) };
}

function surefireSummaries(verdict: VerifyVerdict): { name: string; text: string }[] {
  const lines = verdict.runs.map((r) => ({
    name: `original-${r.index}`,
    text: `Tests run: ${r.testsRun}, Failures: ${r.failures}, Errors: ${r.errors}, Skipped: ${r.skipped}\n`,
  }));
  const s = verdict.suite;
  if (s !== null) lines.push({ name: "suite", text: `Tests run: ${s.testsRun}, Failures: ${s.failures}, Errors: ${s.errors}, Skipped: ${s.skipped}\n` });
  return lines;
}

function verifierCommands(deps: CrewDeps, candidate: Candidate, cluster: Cluster): string[] {
  const image = deps.settings.verifier.imageId;
  const run = (phase: "original" | "suite" | "pit", args: string[]): string => dockerRunArgv(`gs-verify-${phase}`, image, phase, args).join(" ");
  return [run("original", [candidate.testClassName]), run("suite", []), run("pit", [cluster.className])];
}

/** A certificate directory a dead run finished writing: the same id means the same certificate. */
function alreadyWritten(dir: string, certificateId: string): boolean {
  const file = join(dir, "certificate.json");
  if (!existsSync(file)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) && parsed["certificate_id"] === certificateId;
  } catch {
    return false;
  }
}

export async function certifyNode(ctx: ItemContext, deps: CrewDeps): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "certify", holdAs: "certify" }, async (env) => {
    await env.hold("before-effect");
    const s = deps.settings;
    const wv = loadStepOutput(ctx, "write_verify");
    const cluster = loadStepOutput(ctx, "scout")["cluster"] as unknown as Cluster;
    const candidate = wv["candidate"] as unknown as Candidate;
    const verdict = wv["verdict"] as unknown as VerifyVerdict;
    const audit = loadStepOutput(ctx, "accept_audit")["audit"] as unknown as AuditVerdict;
    const writerCosts = wv["writerCosts"] as unknown as CostRecord[];
    const round = Number(wv["rounds"]);

    const parent = classHead(deps, ctx.item.campaignId, cluster.className, ctx.item.id);
    // The candidate must sit on the test file as it is at the class head now; otherwise the commit would drop methods
    // that a newer accepted commit added. The item is not committed: it fails here and starts again from write_verify.
    const stale = await candidateStaleReason(deps, { campaignId: ctx.item.campaignId, className: cluster.className, itemId: ctx.item.id }, candidate);
    if (stale !== undefined) {
      ctx.log.append("certify.stale_candidate", { reason: stale, head: parent }, ctx.item.id);
      throw new Error(`The candidate is stale and is not committed: ${stale}.`);
    }
    const made = await createTestCommit({
      repo: s.targetRepo,
      hooksDir: s.hooksDir,
      scratchDir: join(ctx.stateDir, "tmp-index", ctx.item.id),
      baseCommit: s.target.baseCommit,
      parentCommit: parent,
      testPath: candidate.testPath,
      content: candidate.content,
    });
    const changed = await changedPaths(s.targetRepo, s.hooksDir, made.commit);
    if (changed.length !== 1 || changed[0] !== candidate.testPath) {
      throw new Error(`The commit ${made.commit} changes ${changed.join(", ")}; only ${candidate.testPath} is allowed.`);
    }
    const patch = await patchBetween(s.targetRepo, s.hooksDir, s.target.baseCommit, made.commit, candidate.testPath);
    const docs = await deps.corpus(cluster.className);
    const accepted = writerCosts.find((c) => c.sessionId === candidate.tirionSessionId);
    const pitXml = readPhaseFile(ctx, round, "pit", "pit/mutations.xml") ?? "";
    const input: CertificateInput = {
      campaign: ctx.item.campaignId,
      item: ctx.item.id,
      cluster,
      target: { repository: s.target.repository, upstream: s.target.upstream, baseCommit: s.target.baseCommit },
      finalCandidateCommit: made.commit,
      candidate,
      patch,
      verdict: clusterVerdict(verdict, cluster),
      audit,
      sources: docs,
      verifier: {
        baseImageDigest: s.verifier.baseImageDigest,
        jdk: s.verifier.jdk,
        maven: s.verifier.maven,
        pit: s.verifier.pit,
        junitPlugin: s.verifier.junitPlugin,
        mutators: s.verifier.mutators,
        commands: verifierCommands(deps, candidate, cluster),
        ...reproductionInputs(s.target),
      },
      dockerfile: s.verifier.dockerfile,
      jobScript: s.verifier.jobScript,
      baselineEntries: baselineEntries(deps, cluster.className),
      pitXml,
      surefire: surefireSummaries(verdict),
      tirionServedModels: accepted === undefined ? [] : [...accepted.servedModels],
      costs: [...deps.store.callCosts(ctx.item.id), ...writerCosts],
      additionalKills: additionalKillsOf(deps, verdict, cluster, deps.store.killedKeys(ctx.item.campaignId)),
      nonKillingTests: Array.isArray(wv["nonKillingTests"]) ? (wv["nonKillingTests"] as unknown[]).filter((t): t is string => typeof t === "string") : [],
      external: { state: "unavailable", reason: "SonarQube has not analysed this commit yet; the certificate is provisional" },
    };
    let built;
    try {
      built = buildCertificate(input);
    } catch (error) {
      if (!(error instanceof CertificateBuildError)) throw error;
      return toJson({ next: "record", commit: null, terminal: { disposition: "uncertain", reasons: error.problems.map((p) => `certificate refused: ${p}`) } });
    }

    // The effect: the ref in the local clone.
    const ref = acceptedRefName(ctx.item.campaignId, cluster.className, ctx.item.id);
    const effectKey = `git-ref:${ref}`;
    ctx.ledger.recordEffectIntended(ctx.fence, effectKey, "git-ref");
    ctx.log.append("effect.intended", { kind: "git-ref", ref, commit: made.commit }, ctx.item.id);
    const outcome = await reconcileRef(new GitRepo(s.targetRepo, s.hooksDir), ref, made.commit);
    if (outcome.action === "conflict") {
      ctx.log.append("effect.conflict", { kind: "git-ref", ref, expected: outcome.commit, existing: outcome.existing }, ctx.item.id);
      ctx.ledger.setItemStatus(ctx.fence, ctx.item.id, "parked");
      throw new ParkedError(`${ref} already points to ${outcome.existing}, not ${outcome.commit}; item parked.`);
    }
    ctx.log.append(outcome.action === "created" ? "effect.created" : "effect.reused", { kind: "git-ref", ref, commit: outcome.commit }, ctx.item.id);
    const dir = join(ctx.stateDir, "certificates", ctx.item.id);
    if (!alreadyWritten(dir, built.certificateId)) writeCertificate(dir, built);
    ctx.log.append("certificate.created", { id: built.certificateId, commit: made.commit, provisional: built.document.provisional }, ctx.item.id);
    // The ref and the certificate exist; our ledger does not know yet.
    await env.hold("after-effect");
    ctx.ledger.confirmEffect(ctx.fence, effectKey, `${ref}@${made.commit}`);
    ctx.log.append("effect.confirmed", { kind: "git-ref", ref, commit: made.commit }, ctx.item.id);
    return toJson({ next: "record", terminal: null, commit: made.commit, ref, parent, certificateId: built.certificateId, certificateDir: `certificates/${ctx.item.id}` });
  });
  return result.output;
}
