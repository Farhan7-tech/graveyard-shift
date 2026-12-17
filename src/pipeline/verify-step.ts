/**
 * Durable verification of one candidate.
 *
 * The isolated verifier (src/verify/verifier.ts) runs three container phases. Here each phase is wrapped in a step
 * attempt of its own (`verify-r<round>-<phase>`): a finished phase is reused with its files read back and checked
 * against their recorded hashes, a phase a dead run left open is repeated. Infrastructure results are recorded but
 * never reused. Everything the verifier decides is then derived again from the phase results, which is deterministic.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Candidate, Cluster, VerifyVerdict } from "../contracts.js";
import { writeFileAtomic } from "../fs/atomic.js";
import type { JsonObject } from "../json.js";
import type { PhaseCompleted, PhaseFile, PhaseResult, RunPhaseInput } from "../verify/docker.js";
import { DEFAULT_TIMEOUTS, verifyCandidate, type VerifyResult } from "../verify/verifier.js";
import { attemptRelDir, runStep, type ItemContext } from "../workflow/step-runner.js";
import type { CrewDeps } from "./context.js";

export interface RuleLine {
  readonly rule: string;
  readonly passed: boolean;
  readonly detail: string;
}

export function phaseStepName(round: number, phase: string): string {
  return `verify-r${round}-${phase}`;
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

interface StoredFile {
  readonly path: string;
  readonly sha256: string;
}

function filesDir(ctx: ItemContext, step: string, attempt: number): string {
  return join(ctx.stateDir, attemptRelDir(ctx.item.id, step, attempt), "out");
}

function readStoredFiles(dir: string, files: readonly StoredFile[]): PhaseFile[] | null {
  const out: PhaseFile[] = [];
  for (const f of files) {
    const path = join(dir, ...f.path.split("/"));
    if (!existsSync(path)) return null;
    const data = readFileSync(path);
    if (sha256(data) !== f.sha256) return null;
    out.push({ path: f.path, data, sha256: f.sha256 });
  }
  return out;
}

function serialize(result: PhaseResult): JsonObject {
  if (result.kind === "infrastructure") {
    return structuredClone(result) as unknown as JsonObject;
  }
  return {
    kind: "completed",
    phase: result.phase,
    containerName: result.containerName,
    durationMs: result.durationMs,
    steps: result.steps.map((s) => ({ name: s.name, exitCode: s.exitCode, durationMs: s.durationMs })),
    stderrTail: result.stderrTail,
    files: result.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
  };
}

function storedFilesOf(output: JsonObject): StoredFile[] {
  const files = output["files"];
  return Array.isArray(files) ? (files as unknown as StoredFile[]) : [];
}

function describeResult(result: PhaseResult): string {
  if (result.kind === "infrastructure") return `infrastructure error (${result.reason})`;
  const failed = result.steps.filter((s) => s.exitCode !== 0).map((s) => s.name);
  return failed.length === 0 ? "completed" : `completed, steps failed: ${failed.join(", ")}`;
}

/** Runs one container phase as a durable step. */
export async function runDurablePhase(ctx: ItemContext, deps: CrewDeps, round: number, input: RunPhaseInput): Promise<PhaseResult> {
  const name = phaseStepName(round, input.phase);
  const intact = (output: JsonObject): boolean => {
    if (output["kind"] !== "completed") return false;
    const attempt = ctx.ledger.latestCompletedAttempt(ctx.item.id, name);
    return attempt !== undefined && readStoredFiles(filesDir(ctx, name, attempt.attempt), storedFilesOf(output)) !== null;
  };
  const made: { result?: PhaseResult } = {};
  const stepResult = await runStep(ctx, { name, holdAs: "verify", reusable: intact }, async (env) => {
    const outDir = join(env.dir, "out");
    const phase = await deps.runPhase({ ...input, outDir });
    made.result = phase;
    if (phase.kind === "completed") {
      // The real runner already extracted these files; writing them again makes the step's evidence complete for any runner.
      for (const file of phase.files) writeFileAtomic(join(outDir, ...file.path.split("/")), file.data);
    }
    // The container has finished and its files are on disk; our ledger does not know yet.
    await env.hold("after-effect");
    return serialize(phase);
  });
  const fresh = made.result;
  if (fresh !== undefined) {
    ctx.log.append("verify.phase", { phase: input.phase, round, result: describeResult(fresh), seconds: Math.round(fresh.durationMs / 100) / 10, reused: false }, ctx.item.id);
    return fresh;
  }
  const output = stepResult.output;
  const reusedResult = rebuild(ctx, name, stepResult.attempt, output);
  ctx.log.append("verify.phase", { phase: input.phase, round, result: describeResult(reusedResult), seconds: Math.round(reusedResult.durationMs / 100) / 10, reused: true }, ctx.item.id);
  return reusedResult;
}

function rebuild(ctx: ItemContext, name: string, attempt: number, output: JsonObject): PhaseResult {
  if (output["kind"] !== "completed") return output as unknown as PhaseResult;
  const files = readStoredFiles(filesDir(ctx, name, attempt), storedFilesOf(output));
  if (files === null) throw new Error(`The stored files of ${name} are missing or changed.`);
  return { ...(output as unknown as PhaseCompleted), files };
}

/** Text of a file the final PIT phase of a round wrote. */
export function readPhaseFile(ctx: ItemContext, round: number, phase: string, path: string): string | undefined {
  const name = phaseStepName(round, phase);
  const attempt = ctx.ledger.latestCompletedAttempt(ctx.item.id, name);
  if (attempt === undefined) return undefined;
  const file = join(filesDir(ctx, name, attempt.attempt), ...path.split("/"));
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

export interface VerifyRoundInput {
  readonly round: number;
  readonly candidate: Candidate;
  readonly cluster: Cluster;
}

/** Verifies a candidate; every container phase is a durable step. */
export async function verifyRound(ctx: ItemContext, deps: CrewDeps, input: VerifyRoundInput): Promise<VerifyResult> {
  const s = deps.settings;
  const outDir = join(ctx.stateDir, "artifacts", ctx.item.id, `verify-r${input.round}`);
  const result = await verifyCandidate(
    {
      git: deps.git,
      runPhase: (phase) => runDurablePhase(ctx, deps, input.round, phase),
      now: () => deps.now().getTime(),
    },
    {
      candidate: input.candidate,
      cluster: input.cluster,
      imageId: s.verifier.imageId,
      baseline: { mutations: deps.baselineMutations, testCount: s.baselineTestCount },
      outDir,
      timeouts: DEFAULT_TIMEOUTS,
    },
  );
  return result;
}

/** One line per rule the verifier applied, with its result. */
export function verificationRules(verdict: VerifyVerdict): RuleLine[] {
  const rules: RuleLine[] = [];
  if (verdict.policyFindings.length === 0) {
    rules.push({ rule: "policy: the candidate file follows the test policy", passed: true, detail: "" });
  }
  for (const f of verdict.policyFindings) {
    rules.push({ rule: `policy ${f.rule}`, passed: false, detail: f.message + (f.line === null ? "" : ` (line ${f.line})`) });
  }
  for (const run of verdict.runs) {
    const clean = run.testsRun > 0 && run.failures === 0 && run.errors === 0 && run.skipped === 0;
    rules.push({ rule: `original run ${run.index}: new tests pass alone`, passed: clean, detail: `${run.testsRun} run, ${run.failures} failed, ${run.errors} errors, ${run.skipped} skipped` });
  }
  const suite = verdict.suite;
  if (suite !== null) {
    const clean = suite.exitCode === 0 && suite.failures === 0 && suite.errors === 0;
    rules.push({ rule: "suite: full build with its checks passes", passed: clean, detail: `exit ${suite.exitCode}, ${suite.testsRun} tests, ${suite.failures} failed, ${suite.errors} errors` });
  }
  if (verdict.stage === "complete") {
    rules.push(
      { rule: "pit: no regression and the report matches the baseline", passed: true, detail: "" },
      { rule: "pit: the new test kills a mutation of the cluster", passed: verdict.newlyKilled.length > 0, detail: `${verdict.newlyKilled.length} newly killed` },
    );
  } else {
    for (const reason of verdict.reasons.slice(0, 5)) {
      rules.push({ rule: `${verdict.stage}: rejected`, passed: false, detail: reason.replaceAll("\n", " ").slice(0, 300) });
    }
  }
  return rules;
}
