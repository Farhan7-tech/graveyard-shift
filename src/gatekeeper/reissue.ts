/**
 * Reissuing certificates at the class head.
 *
 * An item accepted before the head states an older final candidate commit. Once the whole class has been rechecked at
 * the head, every such item gets a new certificate from the same builder: final candidate commit = head, the head's
 * test file and patch, the audit of that file, and the verification artifacts of the recheck. The old certificate stays
 * where it is; the new one names it as superseded in the Gatekeeper's records.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  buildCertificate,
  CertificateBuildError,
  parseCertificate,
  sha256Of,
  writeCertificate,
  type AdditionalKillInput,
  type BaselineEntry,
  type CertificateFile,
  type CertificateInput,
} from "../certificate/certificate.js";
import type { AuditVerdict, Candidate, Cluster, VerifyVerdict } from "../contracts.js";
import { isRecord } from "../json.js";
import { reproductionInputs } from "../pipeline/certify-step.js";
import { patchBetween } from "../pipeline/git.js";
import { toRef } from "../pipeline/plan.js";
import { readPhaseFile } from "../pipeline/verify-step.js";
import { dockerRunArgv } from "../verify/docker.js";
import type { ItemContext } from "../workflow/step-runner.js";
import { clip, loadItemEvidence, type GatekeeperDeps, type ItemEvidence } from "./state.js";
import { GatekeeperError, type ClassCertificate, type ClassState } from "./types.js";

/** What a stage's recheck produced, in the form certificates need. */
export interface StageEvidence {
  readonly verdict: VerifyVerdict;
  /** Round number of the recheck's verification steps. */
  readonly round: number;
  /** The audit of exactly `content`. */
  readonly audit: AuditVerdict;
  /** The head's test file. */
  readonly content: string;
}

export function readCertificateFile(stateDir: string, relDir: string): CertificateFile {
  const file = join(stateDir, relDir, "certificate.json");
  if (!existsSync(file)) throw new GatekeeperError(`The certificate ${relDir} does not exist.`);
  const parsed = parseCertificate(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.ok) throw new GatekeeperError(`The certificate ${relDir} cannot be read: ${parsed.error}`);
  return parsed.value;
}

function originalEntry(ctx: ItemContext, itemId: string): ClassCertificate {
  const dir = `certificates/${itemId}`;
  const document = readCertificateFile(ctx.stateDir, dir);
  return { id: document.certificate_id, final: true, supersedes: null, itemId, dir, commit: document.body.target.finalCandidateCommit };
}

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

function verifierCommands(deps: GatekeeperDeps, candidate: Candidate, className: string): string[] {
  const image = deps.settings.verifier.imageId;
  const run = (phase: "original" | "suite" | "pit", args: string[]): string => dockerRunArgv(`gs-verify-${phase}`, image, phase, args).join(" ");
  return [run("original", [candidate.testClassName]), run("suite", []), run("pit", [className])];
}

function baselineEntries(deps: GatekeeperDeps, className: string): BaselineEntry[] {
  return deps.baselineMutations
    .filter((m) => m.mutatedClass === className)
    .map((m) => ({ key: m.key, status: m.status, className: m.mutatedClass, method: m.mutatedMethod, descriptor: m.methodDescription, mutator: m.mutator, line: m.lineNumber }));
}

/** Other survivors of the class that the item's earlier certificate named and the head's test class still kills. */
function additionalKills(deps: GatekeeperDeps, old: CertificateFile, item: ItemEvidence, evidence: StageEvidence): AdditionalKillInput[] {
  const wanted = new Set((old.body.additionalKills ?? []).map((k) => k.key));
  const clusterKeys = new Set(item.cluster.mutations.map((m) => m.key));
  const kills: AdditionalKillInput[] = [];
  for (const outcome of evidence.verdict.mutations) {
    if (!outcome.killedByNewTest || clusterKeys.has(outcome.key) || !wanted.has(outcome.key)) continue;
    const baseline = deps.baselineMutations.find((m) => m.key === outcome.key);
    if (baseline?.mutatedClass === item.cluster.className) kills.push({ ref: toRef(baseline), outcome });
  }
  return kills;
}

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

interface IssueInput {
  readonly state: ClassState;
  readonly current: ClassCertificate;
  readonly evidence: StageEvidence;
}

async function certificateInput(ctx: ItemContext, deps: GatekeeperDeps, issue: IssueInput): Promise<CertificateInput> {
  const { state, current, evidence } = issue;
  const s = deps.settings;
  const item = loadItemEvidence(ctx, current.itemId);
  const old = readCertificateFile(ctx.stateDir, current.dir);
  const candidate: Candidate = { ...item.candidate, content: evidence.content, contentSha256: sha256Of(evidence.content), previousContent: null };
  const docs = await deps.corpus(state.className);
  const accepted = item.writerCosts.find((c) => c.sessionId === candidate.tirionSessionId);
  return {
    campaign: ctx.item.campaignId,
    item: current.itemId,
    cluster: item.cluster,
    target: { repository: s.target.repository, upstream: s.target.upstream, baseCommit: s.target.baseCommit },
    finalCandidateCommit: state.head,
    candidate,
    patch: await patchBetween(s.targetRepo, s.hooksDir, s.target.baseCommit, state.head, state.testPath),
    verdict: clusterVerdict(evidence.verdict, item.cluster),
    audit: evidence.audit,
    sources: docs,
    verifier: {
      baseImageDigest: s.verifier.baseImageDigest,
      jdk: s.verifier.jdk,
      maven: s.verifier.maven,
      pit: s.verifier.pit,
      junitPlugin: s.verifier.junitPlugin,
      mutators: s.verifier.mutators,
      commands: verifierCommands(deps, candidate, state.className),
      ...reproductionInputs(s.target),
    },
    dockerfile: s.verifier.dockerfile,
    jobScript: s.verifier.jobScript,
    baselineEntries: baselineEntries(deps, state.className),
    pitXml: readPhaseFile(ctx, evidence.round, "pit", "pit/mutations.xml") ?? "",
    surefire: surefireSummaries(evidence.verdict),
    tirionServedModels: accepted === undefined ? [] : [...accepted.servedModels],
    costs: [...deps.store.callCosts(current.itemId), ...item.writerCosts],
    additionalKills: additionalKills(deps, old, item, evidence),
    nonKillingTests: [...item.nonKillingTests],
    external: { state: "unavailable", reason: "SonarQube has not analysed this commit yet; the certificate is provisional" },
  };
}

/** The new certificate of one item at the head; the old one is left untouched. */
async function issueOne(ctx: ItemContext, deps: GatekeeperDeps, issue: IssueInput): Promise<ClassCertificate> {
  const { state, current } = issue;
  let built;
  try {
    built = buildCertificate(await certificateInput(ctx, deps, issue));
  } catch (error) {
    if (!(error instanceof CertificateBuildError)) throw error;
    throw new GatekeeperError(clip(`the certificate of ${current.itemId} cannot be reissued at the head: ${error.problems.join("; ")}`));
  }
  const name = `${current.itemId}-${state.head.slice(0, 8)}`;
  const dir = join(ctx.stateDir, "certificates", name);
  if (!alreadyWritten(dir, built.certificateId)) {
    rmSync(dir, { recursive: true, force: true });
    writeCertificate(dir, built);
  }
  ctx.log.append("certificate.reissued", { id: built.certificateId, supersedes: current.id, head: state.head }, ctx.item.id);
  return { id: built.certificateId, final: true, supersedes: current.id, itemId: current.itemId, dir: `certificates/${name}`, commit: state.head };
}

/**
 * The certificates of the class at the head: those already at the head are kept, the others are reissued and the old
 * ones stay, marked as no longer final.
 */
export async function reissueCertificates(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState, evidence: StageEvidence): Promise<ClassCertificate[]> {
  if (evidence.audit.candidateSha256 !== sha256Of(evidence.content)) {
    throw new GatekeeperError("The audit on record covers a different revision than the class head.");
  }
  const all: ClassCertificate[] = [];
  for (const itemId of state.items) {
    const history = state.certificates.filter((c) => c.itemId === itemId);
    const current = history.find((c) => c.final) ?? originalEntry(ctx, itemId);
    if (!history.some((c) => c.id === current.id)) history.push(current);
    if (current.commit === state.head) {
      all.push(...history);
      continue;
    }
    const next = await issueOne(ctx, deps, { state, current, evidence });
    all.push(...history.map((c) => ({ ...c, final: false })), next);
  }
  return all;
}
