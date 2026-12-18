/**
 * The crew's Omega workflow for one cluster, run by AgentWorkflowRunner with our SQLite checkpoints.
 *
 *   input -> scout -> triage (agent) -> accept_brief -> write_verify -> audit (agent) -> accept_audit -> certify -> record -> output
 *
 * Terminal dispositions leave through conditional edges straight to `record`, so no later paid node runs.
 */
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@future-agi/omega-core";
import { auditorSpec } from "../agents/auditor.js";
import { MAX_AGENT_MODEL_CALLS } from "../agents/run-agent.js";
import { isAgentCallFailure } from "../agents/claude-cli-provider.js";
import { agentFailureAnswer, buildTriagerTools, TRIAGER_AGENT_ID, triagerSpec } from "../agents/triager.js";
import { redactSecrets } from "../env.js";
import type { JsonObject } from "../json.js";
import type { ItemRuntime } from "../workflow/coordinator.js";
import { itemThreadId, type ItemContext } from "../workflow/step-runner.js";
import type { LogFields } from "../log/jsonl.js";
import { certifyNode } from "./certify-step.js";
import { restartIfStale } from "./staleness.js";
import { withTransientRetry, type RetryHooks } from "./transient.js";
import type { CrewDeps } from "./context.js";
import { acceptAuditNode, acceptBriefNode, payloadOf, recordDisposition, recordNode, scoutNode, writeVerifyNode } from "./nodes.js";

export const CREW_WORKFLOW_ID = "graveyard-shift-crew";

const TOOL = {
  scout: "gs_scout",
  accept_brief: "gs_accept_brief",
  write_verify: "gs_write_verify",
  accept_audit: "gs_accept_audit",
  certify: "gs_certify",
  record: "gs_record",
} as const;

/** The edge condition: the decision node's tool result names the next node. */
function goes(next: string): { condition: { path: string; equals: string } } {
  return { condition: { path: "output.content.next", equals: next } };
}

/** The graph. It does not depend on the models, so a saved checkpoint resumes whatever the environment says. */
export function buildCrewWorkflow(): AgentWorkflow {
  // The steps keep the agents' ids only; the specs (and models) are given to the runner.
  const triager = triagerSpec("unset");
  const auditor = auditorSpec("unset");
  return defineWorkflow({
    id: CREW_WORKFLOW_ID,
    name: "Graveyard Shift cluster crew",
    steps: [
      inputStep("input"),
      toolStep("scout", TOOL.scout),
      agentStep("triage", triager, { inputFrom: "nodes.scout.content.prompt" }),
      toolStep("accept_brief", TOOL.accept_brief),
      toolStep("write_verify", TOOL.write_verify),
      agentStep("audit", auditor, { inputFrom: "nodes.write_verify.content.auditPrompt" }),
      toolStep("accept_audit", TOOL.accept_audit),
      toolStep("certify", TOOL.certify),
      toolStep("record", TOOL.record),
      outputStep("output"),
    ],
    edges: [
      workflowEdge("input", "scout"),
      workflowEdge("scout", "triage", goes("triage")),
      workflowEdge("scout", "record", { kind: "fallback" }),
      workflowEdge("triage", "accept_brief"),
      workflowEdge("accept_brief", "write_verify", goes("write_verify")),
      workflowEdge("accept_brief", "record", { kind: "fallback" }),
      workflowEdge("write_verify", "audit", goes("audit")),
      workflowEdge("write_verify", "record", { kind: "fallback" }),
      workflowEdge("audit", "accept_audit"),
      workflowEdge("accept_audit", "certify", goes("certify")),
      workflowEdge("accept_audit", "record", { kind: "fallback" }),
      workflowEdge("certify", "record"),
      workflowEdge("record", "output"),
    ],
  }).workflow;
}

type Body = (ctx: ItemContext, deps: CrewDeps, input: JsonObject) => Promise<JsonObject>;

function registerTools(ctx: ItemContext, deps: CrewDeps, registry: ToolRegistry): void {
  const bodies: Record<keyof typeof TOOL, Body> = {
    scout: (c, d) => scoutNode(c, d),
    accept_brief: acceptBriefNode,
    write_verify: (c, d) => writeVerifyNode(c, d),
    accept_audit: acceptAuditNode,
    certify: (c, d) => certifyNode(c, d),
    record: (c, d) => recordNode(c, d),
  };
  for (const [step, name] of Object.entries(TOOL) as [keyof typeof TOOL, string][]) {
    registry.register(
      tool({
        name,
        description: `Crew step: ${step}. State comes from the ledger and artifacts.`,
        inputSchema: { type: "object", additionalProperties: true },
        annotations: { idempotent: true },
        mutating: step === "certify" || step === "record",
        execute: (input) => bodies[step](ctx, deps, input),
      }),
    );
  }
}

function onWorkflowEvent(ctx: ItemContext, deps: CrewDeps) {
  const thread = itemThreadId(ctx);
  return (event: AgentWorkflowStreamEvent): void => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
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
    } else if (event.kind === "workflow.step.finished" && event.step !== undefined && event.nodeId !== undefined) {
      const seconds = (Date.parse(event.step.endedAt) - Date.parse(event.step.startedAt)) / 1000;
      if (Number.isFinite(seconds) && seconds >= 0) deps.store.addStageSeconds(ctx.item.id, event.nodeId, seconds);
    } else if (event.kind === "workflow.step.failed") {
      recordStepFailure(ctx, deps, event);
    }
  };
}

/** A failed node is not a verdict on the cluster: it is recorded as an infrastructure error, to be retried. */
function recordStepFailure(ctx: ItemContext, deps: CrewDeps, event: AgentWorkflowStreamEvent): void {
  if (deps.store.item(ctx.item.id)?.disposition === "infrastructure_error") return;
  const message = redactSecrets(event.error ?? "the step failed").slice(0, 400);
  recordDisposition(ctx, deps, payloadOf(ctx).cluster, "infrastructure_error", [`${event.nodeId ?? "step"}: ${message}`], 0, null);
}

/**
 * A view of `provider` in which a failed call of the Triager (a timeout, an error result, an unusable answer of the
 * CLI) comes back as a recorded agent failure instead of an exception, so the item ends with the disposition
 * agent_failure and not as an infrastructure error. Every other error (a spent budget, a lost lease, a missing
 * executable) still propagates, and so does any failure of another agent served by the same provider.
 */
function softFailing(provider: ModelProvider, retry: Omit<RetryHooks, "onRetry">, log: (event: string, fields: LogFields) => void): ModelProvider {
  return Object.create(provider, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        try {
          // A transient failure (timeout, network, 5xx, rate limit) is repeated after a pause before it counts as a failure.
          return await withTransientRetry(() => provider.generate(request), {
            ...retry,
            onRetry: (attempt, delayMs, error) =>
              log("model.retry", {
                level: "warning",
                agent: request.agent.id,
                attempt,
                delay_ms: delayMs,
                error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300),
              }),
          });
        } catch (error) {
          if (request.agent.id !== TRIAGER_AGENT_ID || !isAgentCallFailure(error)) throw error;
          const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400);
          return { content: agentFailureAnswer(message), metadata: { servedModels: [] } };
        }
      },
    },
  }) as ModelProvider;
}

/** The runtime and runner of one item: its own durable providers and, for a provider with tool calls, the Triager's read-only tools. */
export async function createCrewRunner(ctx: ItemContext, deps: CrewDeps): Promise<AgentWorkflowRunner> {
  const { cluster } = payloadOf(ctx);
  const docs = await deps.corpus(cluster.className);
  const tools = new ToolRegistry({ validateInput: true });
  registerTools(ctx, deps, tools);
  if (deps.settings.triagerTools) for (const t of buildTriagerTools(docs)) tools.register(t);
  const pair = deps.providers(ctx.item.id);
  const providers = new ProviderRegistry().register(softFailing(pair.triager, { sleep: deps.sleep }, (e, f) => ctx.log.append(e, f, ctx.item.id)));
  if (pair.auditor.id !== pair.triager.id) providers.register(softFailing(pair.auditor, { sleep: deps.sleep }, (e, f) => ctx.log.append(e, f, ctx.item.id)));
  const runtime = new OmegaRuntime({
    tools,
    providers,
    maxTurns: MAX_AGENT_MODEL_CALLS,
    onTurnLimit: "error",
    maxModelCalls: MAX_AGENT_MODEL_CALLS,
    onModelCallLimit: "throw",
    modelRetry: false,
    autoTracing: false,
    contextCapture: "off",
    preFinishCheck: false,
  });
  return new AgentWorkflowRunner({
    runtime,
    journal: false,
    agents: [triagerSpec(deps.settings.triagerModel, deps.settings.triagerTools), auditorSpec(deps.settings.auditorModel)],
    onEvent: onWorkflowEvent(ctx, deps),
  });
}

export function crewRuntime(deps: CrewDeps): ItemRuntime {
  return {
    workflow: buildCrewWorkflow(),
    createRunner: (ctx) => createCrewRunner(ctx, deps),
    restartIfStale: (ctx) => restartIfStale(ctx, deps),
  };
}
