/**
 * One durable Writer round.
 *
 * The round is a step attempt of its own (`writer-r<round>`), so a finished round is reused and never paid twice. Before
 * Tirion starts, budget is reserved and the reservation is written next to the attempt. The Tirion child's process id
 * is recorded in the ledger. If a run dies while the round is open, the next run finds the attempt first:
 *
 *  1. a Tirion process still alive for it is waited for, up to its own timeout;
 *  2. a complete result file together with the finished test (or an untouched checkout holding exactly the one
 *     permitted file) is adopted: the work was done, only our books were not updated ("writer.adopted");
 *  3. otherwise the outcome is unknown: the reservation stays charged as an unknown cost and one new attempt follows
 *     ("writer.outcome_unknown").
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Candidate, CostRecord } from "../contracts.js";
import { redactSecrets, tirionChildEnv } from "../env.js";
import { servedModels } from "../evidence/tirion-session.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import { isRecord, type JsonObject } from "../json.js";
import { runStep, type ItemContext, type RecoveryInfo } from "../workflow/step-runner.js";
import {
  DEFAULT_MAX_MODEL_REQUESTS,
  testClassNameFor,
  testPathFor,
  writeTest,
  type TirionRunner,
  type TirionRunOutcome,
  type TirionRunSpec,
  type WriteTestInput,
  type WriteTestResult,
} from "../writer/tirion-writer.js";
import type { Cluster, TestBrief } from "../contracts.js";
import { CrewLog, codeBlock } from "./crew-log.js";
import type { CrewDeps } from "./context.js";
import { removeWorktree, runGit } from "./git.js";

const KILL_GRACE_MS = 60_000;
const POLL_MS = 500;
const MAX_TEST_BYTES = 256 * 1024;
/** Failures that happen before Tirion started: no model was called, nothing was spent. */
const NEVER_STARTED = new Set(["invalid_input", "checkout_failed", "settings_failed"]);

export interface WriterRoundParams {
  readonly round: number;
  readonly cluster: Cluster;
  readonly brief: TestBrief;
  readonly previousContent: string | null;
  readonly feedback: readonly string[];
}

export interface WriterRoundOutput {
  readonly ok: boolean;
  /** The failure is not the candidate's fault (no checkout, no settings): it is not a rejected round. */
  readonly infrastructure: boolean;
  readonly kind: string | null;
  readonly reason: string | null;
  readonly candidate: Candidate | null;
  readonly cost: CostRecord | null;
  readonly changedFiles: readonly string[];
  readonly round: number;
  readonly adopted: boolean;
}

interface Reservation {
  readonly callId: string;
  readonly round: number;
  readonly startedAt: string;
  readonly testPath: string;
  readonly timeoutSeconds: number;
}

export function writerStepName(round: number): string {
  return `writer-r${round}`;
}

function killTree(pid: number | undefined, kill: () => void): void {
  if (pid !== undefined && process.platform === "win32") {
    const taskkill = join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "taskkill.exe");
    spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", kill);
    return;
  }
  kill();
}

/** Like the Writer's own runner, but it reports the child's process id as soon as the child exists. */
export function trackedTirionRunner(onSpawn: (pid: number) => void): TirionRunner {
  return (spec: TirionRunSpec) =>
    new Promise<TirionRunOutcome>((resolve) => {
      let child;
      try {
        child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: spec.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
      } catch (error) {
        resolve({ exitCode: null, timedOut: false, stderr: "", spawnError: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (child.pid !== undefined) onSpawn(child.pid);
      let pending = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (outcome: TirionRunOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pending !== "") spec.onStdoutLine(pending);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid, () => child.kill());
      }, spec.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        lines.filter((l) => l.trim() !== "").forEach((l) => spec.onStdoutLine(l));
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-64 * 1024);
      });
      child.on("error", (error) => finish({ exitCode: null, timedOut, stderr, spawnError: error.message }));
      child.on("close", (exitCode) => finish({ exitCode, timedOut, stderr, spawnError: null }));
    });
}

function toOutput(result: WriteTestResult, round: number, cost: CostRecord | null, adopted: boolean): WriterRoundOutput {
  if (result.ok) {
    return {
      ok: true,
      infrastructure: false,
      kind: null,
      reason: null,
      candidate: result.candidate,
      cost,
      changedFiles: result.changedFiles,
      round,
      adopted,
    };
  }
  return {
    ok: false,
    infrastructure: NEVER_STARTED.has(result.kind),
    kind: result.kind,
    reason: redactSecrets(result.reason),
    candidate: null,
    cost,
    changedFiles: [],
    round,
    adopted,
  };
}

function asJson(output: WriterRoundOutput): JsonObject {
  return JSON.parse(JSON.stringify(output)) as JsonObject;
}

/** The cost record under the id the reservation was made with. */
function costUnderReservation(cost: CostRecord | null, callId: string): CostRecord | null {
  return cost === null ? null : { ...cost, callId };
}

function settleRound(deps: CrewDeps, ctx: ItemContext, result: WriteTestResult, callId: string): CostRecord | null {
  const cost = costUnderReservation(result.cost, callId);
  if (cost !== null) {
    deps.costs.settle(cost);
    return cost;
  }
  if (!result.ok && NEVER_STARTED.has(result.kind)) {
    deps.costs.release(callId);
    return null;
  }
  // Tirion may have run and spent money without reporting it: unknown, never zero.
  deps.costs.settleUnknown(callId, { agent: "writer", item: ctx.item.id, model: "unknown", startedAt: deps.now().toISOString() });
  return null;
}

function writerInput(
  ctx: ItemContext,
  deps: CrewDeps,
  params: WriterRoundParams,
  attemptDir: string,
  runner: TirionRunner | undefined,
): WriteTestInput {
  const s = deps.settings;
  return {
    itemId: ctx.item.id,
    targetRepo: s.targetRepo,
    baseCommit: s.target.baseCommit,
    cluster: params.cluster,
    brief: params.brief,
    previousContent: params.previousContent,
    feedback: params.feedback,
    round: params.round,
    attemptDir,
    timeoutSeconds: s.writerTimeoutSeconds,
    maxModelRequests: DEFAULT_MAX_MODEL_REQUESTS,
    now: deps.now,
    ...(runner === undefined ? {} : { runner }),
    ...(deps.tirionPath === undefined ? {} : { tirionPath: deps.tirionPath }),
    ...(deps.userSettingsPath === undefined ? {} : { userSettingsPath: deps.userSettingsPath }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    onEvent: (event) => {
      ctx.log.append("writer.tool", { tool: event.tool, path: event.path }, ctx.item.id);
      if (event.code !== null && ctx.log instanceof CrewLog) {
        ctx.log.display(codeBlock(`${event.tool} ${event.path ?? ""}`.trimEnd(), event.code));
      }
    },
  };
}

/** Runs (or reuses, or adopts) one Writer round. */
export async function runWriterRound(
  ctx: ItemContext,
  deps: CrewDeps,
  params: WriterRoundParams,
): Promise<{ output: WriterRoundOutput; reused: boolean }> {
  const name = writerStepName(params.round);
  const result = await runStep(
    ctx,
    {
      name,
      holdAs: "writer",
      reusable: (o) => o["infrastructure"] !== true,
      recover: (info) => recoverRound(ctx, deps, params, info),
    },
    async (env) => {
      const callId = `writer:${ctx.item.id}:r${params.round}:a${env.attempt}`;
      const testPath = testPathFor(params.cluster.className);
      deps.costs.reserve(callId, deps.settings.writerRoundUsd, "writer", ctx.item.id);
      const reservation: Reservation = {
        callId,
        round: params.round,
        startedAt: deps.now().toISOString(),
        testPath,
        timeoutSeconds: deps.settings.writerTimeoutSeconds,
      };
      writeJsonAtomic(join(env.dir, "reservation.json"), reservation);
      ctx.log.append("writer.started", { round: params.round, call_id: callId, feedback: params.feedback.length }, ctx.item.id);
      const runner =
        deps.tirionRunner ??
        trackedTirionRunner((pid) => ctx.ledger.setAttemptChildPid(ctx.fence, ctx.item.id, name, env.attempt, pid));
      const written = await writeTest(writerInput(ctx, deps, params, env.dir, runner));
      // Tirion has finished; our ledger does not know yet. A kill here is what recovery adopts.
      await env.hold("after-effect");
      const cost = settleRound(deps, ctx, written, callId);
      return asJson(toOutput(written, params.round, cost, false));
    },
  );
  const output = result.output as unknown as WriterRoundOutput;
  logCompleted(ctx, output, result.reused);
  return { output, reused: result.reused };
}

function logCompleted(ctx: ItemContext, output: WriterRoundOutput, reused: boolean): void {
  if (reused) return;
  ctx.log.append(
    "writer.completed",
    {
      round: output.round,
      outcome: output.ok ? "ok" : (output.kind ?? "failed"),
      session: output.candidate?.tirionSessionId ?? output.cost?.sessionId ?? null,
      cost_usd: output.cost?.costUsd ?? null,
      served_models: output.cost === null ? [] : [...output.cost.servedModels],
      reason: output.reason,
    },
    ctx.item.id,
  );
  if (output.candidate !== null && ctx.log instanceof CrewLog) {
    ctx.log.display(codeBlock(`${output.candidate.testPath} (round ${output.round})`, output.candidate.content));
  }
}

// ---------------------------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------------------------

function readReservation(dir: string): Reservation | undefined {
  const path = join(dir, "reservation.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || typeof parsed["callId"] !== "string" || typeof parsed["testPath"] !== "string") return undefined;
    return {
      callId: parsed["callId"],
      round: Number(parsed["round"]),
      startedAt: typeof parsed["startedAt"] === "string" ? parsed["startedAt"] : new Date(0).toISOString(),
      testPath: parsed["testPath"],
      timeoutSeconds: Number(parsed["timeoutSeconds"]),
    };
  } catch {
    return undefined;
  }
}

interface TirionResultFile {
  readonly sessionId: string;
  readonly configuredModel: string | null;
  readonly servedModels: readonly string[];
  readonly costMicros: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A result file counts only when it names a session and its outcome is "completed". */
export function readCompleteResult(path: string): TirionResultFile | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || typeof parsed["session_id"] !== "string" || parsed["session_id"] === "") return null;
    const outcome = isRecord(parsed["outcome"]) ? parsed["outcome"] : {};
    if (outcome["status"] !== "completed") return null;
    const usage = isRecord(parsed["usage"]) ? parsed["usage"] : {};
    const session = isRecord(usage["session"]) ? usage["session"] : {};
    return {
      sessionId: parsed["session_id"],
      configuredModel: typeof parsed["configured_model"] === "string" ? parsed["configured_model"] : null,
      servedModels: servedModels(session["provider_requests"]),
      costMicros: numberOrNull(session["estimated_usd_micros"]),
      inputTokens: numberOrNull(session["input_tokens"]),
      outputTokens: numberOrNull(session["output_tokens"]),
      cacheReadTokens: numberOrNull(session["cached_input_tokens"]),
      cacheWriteTokens: numberOrNull(session["cache_write_input_tokens"]),
    };
  } catch {
    return null;
  }
}

function readUtf8File(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_TEST_BYTES) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return null;
  }
}

/** The finished test of a dead round: the file the Writer saved, else the one permitted file of an untouched checkout. */
async function finishedTest(deps: CrewDeps, dir: string, testPath: string): Promise<string | null> {
  const saved = readUtf8File(join(dir, "candidate-test.java"));
  if (saved !== null) return saved;
  const checkout = join(dir, "checkout");
  if (!existsSync(checkout)) return null;
  const status = await runGit(checkout, deps.settings.hooksDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--no-renames"]);
  if (status.code !== 0) return null;
  const touched = status.stdout.split("\0").filter((e) => e.length > 3).map((e) => e.slice(3));
  if (touched.length !== 1 || touched[0] !== testPath) return null;
  return readUtf8File(join(checkout, ...testPath.split("/")));
}

function costFromResult(result: TirionResultFile, callId: string, startedAt: string, finishedAt: string, itemId: string): CostRecord {
  const costUsd = result.costMicros === null ? null : result.costMicros / 1_000_000;
  return {
    callId,
    agent: "writer",
    item: itemId,
    provider: "tirion",
    configuredModel: result.configuredModel ?? "unknown",
    servedModels: [...result.servedModels],
    sessionId: result.sessionId,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    cacheReadTokens: result.cacheReadTokens,
    cacheWriteTokens: result.cacheWriteTokens,
    costUsd,
    costSource: costUsd === null ? "unknown" : "local_estimate",
    startedAt,
    finishedAt,
    outcome: "ok",
  };
}

async function waitForChild(deps: CrewDeps, pid: number, reservation: Reservation | undefined, ctx: ItemContext): Promise<void> {
  const limitMs = ((reservation?.timeoutSeconds ?? deps.settings.writerTimeoutSeconds) * 1000) + KILL_GRACE_MS;
  const deadline = deps.now().getTime() + limitMs;
  ctx.log.append("writer.waiting", { child_pid: pid, max_seconds: Math.round(limitMs / 1000) }, ctx.item.id);
  while (deps.isProcessAlive(pid) && deps.now().getTime() < deadline) {
    await deps.sleep(POLL_MS);
  }
}

async function adopt(
  ctx: ItemContext,
  deps: CrewDeps,
  params: WriterRoundParams,
  dir: string,
  reservation: Reservation,
): Promise<WriterRoundOutput | undefined> {
  const result = readCompleteResult(join(dir, "tirion-result.json"));
  if (result === null) return undefined;
  const content = await finishedTest(deps, dir, reservation.testPath);
  if (content === null || content === params.previousContent) return undefined;
  const finishedAt = new Date(statSync(join(dir, "tirion-result.json")).mtimeMs).toISOString();
  const cost = costFromResult(result, reservation.callId, reservation.startedAt, finishedAt, ctx.item.id);
  const candidate: Candidate = {
    clusterId: params.cluster.id,
    className: params.cluster.className,
    testPath: reservation.testPath,
    testClassName: testClassNameFor(params.cluster.className),
    content,
    contentSha256: createHash("sha256").update(content, "utf8").digest("hex"),
    baseCommit: deps.settings.target.baseCommit,
    previousContent: params.previousContent,
    round: params.round,
    tirionSessionId: result.sessionId,
  };
  deps.costs.settle(cost);
  return { ok: true, infrastructure: false, kind: null, reason: null, candidate, cost, changedFiles: [reservation.testPath], round: params.round, adopted: true };
}

async function dropCheckout(deps: CrewDeps, dir: string): Promise<void> {
  try {
    await removeWorktree(deps.settings.targetRepo, deps.settings.hooksDir, join(dir, "checkout"));
  } catch {
    // The directory is deleted with the discarded attempt; a stale registration is pruned by the next worktree command.
  }
}

async function recoverRound(ctx: ItemContext, deps: CrewDeps, params: WriterRoundParams, info: RecoveryInfo): Promise<JsonObject | undefined> {
  const unfinished = [...info.unfinished];
  const newest = unfinished.pop();
  for (const attempt of unfinished) settleLeftover(ctx, deps, info.dirOf(attempt.attempt), params.round);
  if (newest === undefined) return undefined;
  const dir = info.dirOf(newest.attempt);
  const reservation = readReservation(dir);
  if (newest.childPid !== undefined && deps.isProcessAlive(newest.childPid)) {
    await waitForChild(deps, newest.childPid, reservation, ctx);
  }
  if (reservation !== undefined) {
    const adopted = await adopt(ctx, deps, params, dir, reservation);
    if (adopted !== undefined) {
      await dropCheckout(deps, dir);
      sweepOpenReservations(ctx, deps, params.round, reservation.callId);
      ctx.log.append(
        "writer.adopted",
        { round: params.round, attempt: newest.attempt, session: adopted.candidate?.tirionSessionId ?? null, cost_usd: adopted.cost?.costUsd ?? null },
        ctx.item.id,
      );
      return asJson(adopted);
    }
  }
  settleLeftover(ctx, deps, dir, params.round);
  sweepOpenReservations(ctx, deps, params.round, null);
  await dropCheckout(deps, dir);
  return undefined;
}

/**
 * A reservation whose reservation.json was never written (the run died between the two) is still open in our table:
 * it is closed as an unknown cost too, so no reservation of a dead round is left open.
 */
function sweepOpenReservations(ctx: ItemContext, deps: CrewDeps, round: number, keep: string | null): void {
  const prefix = `writer:${ctx.item.id}:r${round}:`;
  for (const open of deps.store.openReservations()) {
    if (!open.callId.startsWith(prefix) || open.callId === keep) continue;
    deps.costs.settleUnknown(open.callId, { agent: "writer", item: ctx.item.id, model: "unknown", startedAt: deps.now().toISOString() });
    ctx.log.append(
      "writer.outcome_unknown",
      { round, call_id: open.callId, reservation_kept_as_charged: true, note: "a reservation of a dead round was still open" },
      ctx.item.id,
    );
  }
}

/** An unfinished attempt that cannot be adopted: its reservation stays charged as an unknown cost. */
function settleLeftover(ctx: ItemContext, deps: CrewDeps, dir: string, round: number): void {
  const reservation = readReservation(dir);
  if (reservation === undefined || !deps.costs.isOpen(reservation.callId)) return;
  deps.costs.settleUnknown(reservation.callId, { agent: "writer", item: ctx.item.id, model: "unknown", startedAt: reservation.startedAt });
  ctx.log.append(
    "writer.outcome_unknown",
    { round, call_id: reservation.callId, reservation_kept_as_charged: true, note: "the run that made this round died before its result was recorded" },
    ctx.item.id,
  );
}

