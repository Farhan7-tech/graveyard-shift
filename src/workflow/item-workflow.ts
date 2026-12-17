import { basename, join, resolve } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { writeJsonAtomic } from "../fs/atomic.js";
import type { JsonObject } from "../json.js";
import { isRecord } from "../json.js";
import { describeOutput, runChild } from "./child.js";
import { GitRepo, itemRefName, reconcileRef } from "./git-ref.js";
import { parsePayload } from "./payload.js";
import { itemThreadId, loadStepOutput, runStep, type ItemContext } from "./step-runner.js";

export const ITEM_WORKFLOW_ID = "graveyard-shift-item";
export const ITEM_STEPS = ["select", "verify", "publish", "report"] as const;
export type ItemStep = (typeof ITEM_STEPS)[number];

/** The item cannot proceed and must not be retried automatically (a human resolves it). */
export class ParkedError extends Error {
  override readonly name = "ParkedError";
}

const TOOL_NAME: Record<ItemStep, string> = {
  select: "gs_select",
  verify: "gs_verify",
  publish: "gs_publish",
  report: "gs_report",
};

function asString(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${what} is missing from the recorded plan.`);
  }
  return value;
}

/** select: validate the payload and record the plan. */
async function selectStep(ctx: ItemContext): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "select" }, async (env) => {
    await env.hold("before-effect");
    const parsed = parsePayload(ctx.item.payload);
    if (!parsed.ok) {
      throw new Error(`Invalid payload for ${ctx.item.key}: ${parsed.errors.join("; ")}`);
    }
    const { payload } = parsed;
    const plan: JsonObject = {
      key: ctx.item.key,
      ref: itemRefName(ctx.item.campaignId, ctx.item.id),
      verify: {
        argv: [...payload.verify.argv],
        timeoutMs: payload.verify.timeoutMs,
        ...(payload.verify.cwd === undefined ? {} : { cwd: payload.verify.cwd }),
      },
      publish: { repoPath: payload.publish.repoPath, commit: payload.publish.commit },
    };
    await env.hold("after-effect");
    return plan;
  });
  return result.output;
}

/** verify: one real child command, argv array, outer timeout, attempt-specific output directory. */
async function verifyStep(ctx: ItemContext): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "verify", reusable: (output) => output.passed === true }, async (env) => {
    const plan = loadStepOutput(ctx, "select");
    const verify = plan.verify;
    if (!isRecord(verify) || !Array.isArray(verify.argv) || typeof verify.timeoutMs !== "number") {
      throw new Error("The recorded plan has no verify command.");
    }
    const argv = verify.argv.map(String);
    await env.hold("before-effect");
    const stdoutPath = join(env.dir, "stdout.txt");
    const stderrPath = join(env.dir, "stderr.txt");
    const child = await runChild({
      argv,
      cwd: typeof verify.cwd === "string" ? resolve(verify.cwd) : env.dir,
      timeoutMs: verify.timeoutMs,
      stdoutPath,
      stderrPath,
      onSpawn: async (pid) => {
        ctx.ledger.setAttemptChildPid(ctx.fence, ctx.item.id, "verify", env.attempt, pid);
        ctx.log.append(
          "verify.child.started",
          { attempt: env.attempt, child_pid: pid, program: basename(argv[0] ?? ""), argc: argv.length },
          ctx.item.id,
        );
        await env.hold("running");
      },
    });
    const passed = child.spawnError === undefined && !child.timedOut && child.exitCode === 0;
    await env.hold("after-effect");
    return {
      passed,
      exitCode: child.exitCode,
      signal: child.signal,
      timedOut: child.timedOut,
      spawnError: child.spawnError ?? null,
      childPid: child.pid ?? null,
      durationMs: child.durationMs,
      stdout: { path: `${env.relDir}/stdout.txt`, ...describeOutput(stdoutPath) },
      stderr: { path: `${env.relDir}/stderr.txt`, ...describeOutput(stderrPath) },
    };
  });
  if (result.output.passed !== true) {
    const output = result.output;
    throw new Error(
      `Verification failed for ${ctx.item.key}: exit ${JSON.stringify(output.exitCode)}, timed out ${JSON.stringify(output.timedOut)}` +
        (typeof output.spawnError === "string" ? `, ${output.spawnError}` : ""),
    );
  }
  return result.output;
}

/** publish: create refs/graveyard/<campaign>/<item id> with reconcile-before-act. */
async function publishStep(ctx: ItemContext, hooksDir: string): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "publish" }, async (env) => {
    const plan = loadStepOutput(ctx, "select");
    const ref = asString(plan.ref, "ref");
    const publish = plan.publish;
    if (!isRecord(publish)) {
      throw new Error("The recorded plan has no publish target.");
    }
    const repoPath = resolve(asString(publish.repoPath, "repoPath"));
    const wanted = asString(publish.commit, "commit");
    const effectKey = `git-ref:${ref}`;
    ctx.ledger.recordEffectIntended(ctx.fence, effectKey, "git-ref");
    ctx.log.append("effect.intended", { kind: "git-ref", ref, commit: wanted }, ctx.item.id);
    await env.hold("before-effect");
    const outcome = await reconcileRef(new GitRepo(repoPath, hooksDir), ref, wanted);
    if (outcome.action === "conflict") {
      ctx.log.append("effect.conflict", { kind: "git-ref", ref, expected: outcome.commit, existing: outcome.existing }, ctx.item.id);
      ctx.ledger.setItemStatus(ctx.fence, ctx.item.id, "parked");
      throw new ParkedError(`${ref} already points to ${outcome.existing}, not ${outcome.commit}; item parked.`);
    }
    ctx.log.append(outcome.action === "created" ? "effect.created" : "effect.reused", { kind: "git-ref", ref, commit: outcome.commit }, ctx.item.id);
    await env.hold("after-effect");
    ctx.ledger.confirmEffect(ctx.fence, effectKey, `${ref}@${outcome.commit}`);
    ctx.log.append("effect.confirmed", { kind: "git-ref", ref, commit: outcome.commit }, ctx.item.id);
    return { ref, commit: outcome.commit, action: outcome.action };
  });
  return result.output;
}

/** report: a small JSON record per item, written atomically. */
async function reportStep(ctx: ItemContext): Promise<JsonObject> {
  const result = await runStep(ctx, { name: "report" }, async (env) => {
    await env.hold("before-effect");
    const plan = loadStepOutput(ctx, "select");
    const verify = loadStepOutput(ctx, "verify");
    const publish = loadStepOutput(ctx, "publish");
    const attempts: JsonObject = {};
    for (const step of ITEM_STEPS) {
      attempts[step] = ctx.ledger.listAttempts(ctx.item.id, step).length;
    }
    const record: JsonObject = {
      campaign: ctx.item.campaignId,
      item: ctx.item.id,
      key: ctx.item.key,
      ref: plan.ref ?? null,
      commit: publish.commit ?? null,
      publish_action: publish.action ?? null,
      verify: { passed: verify.passed ?? null, exitCode: verify.exitCode ?? null, durationMs: verify.durationMs ?? null },
      attempts,
    };
    const relPath = `artifacts/${ctx.item.id}/report.json`;
    writeJsonAtomic(join(ctx.stateDir, relPath), record);
    await env.hold("after-effect");
    return { report: relPath };
  });
  return result.output;
}

/** The workflow graph. It is identical for every item, as Omega refuses to resume under a changed graph. */
export function buildItemWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: ITEM_WORKFLOW_ID,
    name: "Graveyard Shift work item",
    steps: [
      inputStep("input"),
      ...ITEM_STEPS.map((step) => toolStep(step, TOOL_NAME[step])),
      outputStep("output"),
    ],
  }).workflow;
}

function buildToolRegistry(ctx: ItemContext, hooksDir: string): ToolRegistry {
  const registry = new ToolRegistry({ validateInput: true });
  const inputSchema = { type: "object", additionalProperties: true };
  const bodies: Record<ItemStep, () => Promise<JsonObject>> = {
    select: () => selectStep(ctx),
    verify: () => verifyStep(ctx),
    publish: () => publishStep(ctx, hooksDir),
    report: () => reportStep(ctx),
  };
  for (const step of ITEM_STEPS) {
    registry.register(
      tool({
        name: TOOL_NAME[step],
        description: `Work item step: ${step}. Arguments are ignored; state comes from the ledger and artifacts.`,
        inputSchema,
        // Re-running after a crash is safe: every step reconciles against durable state first.
        annotations: { idempotent: true },
        mutating: step === "publish" || step === "report",
        execute: bodies[step],
      }),
    );
  }
  return registry;
}

export interface ItemRunnerOptions {
  /** Empty directory used as core.hooksPath so Git hooks never run. */
  readonly hooksDir: string;
  /** Called after each saved checkpoint, for logging. */
  readonly onCheckpointSaved?: (checkpoint: AgentWorkflowCheckpoint) => void;
}

/**
 * Builds an Omega runner for one item. Every `workflow.checkpointed` event is saved to the
 * ledger before the runner starts the next superstep (the runner awaits onEvent), so a
 * killed process can resume from the last saved checkpoint. Omega's own run stores and chat
 * memory are not used.
 */
export function createItemRunner(ctx: ItemContext, options: ItemRunnerOptions): AgentWorkflowRunner {
  const runtime = new OmegaRuntime({
    tools: buildToolRegistry(ctx, options.hooksDir),
    providers: new ProviderRegistry(),
    autoTracing: false,
  });
  const thread = itemThreadId(ctx);
  return new AgentWorkflowRunner({
    runtime,
    journal: false,
    onEvent: (event: AgentWorkflowStreamEvent): void => {
      if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) {
        return;
      }
      const checkpoint = event.checkpoint;
      const inserted = ctx.ledger.saveCheckpoint(ctx.fence, thread, checkpoint.id, JSON.stringify(checkpoint));
      ctx.log.append(
        "checkpoint.saved",
        {
          checkpoint_id: checkpoint.id,
          phase: checkpoint.phase,
          superstep: checkpoint.superstep,
          step: checkpoint.completedNodeIds[checkpoint.completedNodeIds.length - 1] ?? null,
          inserted,
        },
        ctx.item.id,
      );
      options.onCheckpointSaved?.(checkpoint);
    },
  });
}
