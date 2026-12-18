/**
 * The Gatekeeper's Omega workflow for one class, run by AgentWorkflowRunner with the crew's SQLite checkpoints.
 *
 *   input -> prepare -> recheck -> reissue -> publish -> sonar -> decide
 *                                                                  |-> externalize -> conclude
 *                                                                  `-> correct -> audit (agent) -> accept_fix
 *                                                                        -> reissue_fix -> publish_fix -> sonar_fix
 *                                                                        -> decide_fix -> externalize | conclude
 *
 * A step that cannot go on routes straight to `conclude` with a blocker, through the fallback edge. The graph does not
 * depend on the models, so a saved checkpoint resumes whatever the environment says.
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
} from "@future-agi/omega-core";
import { auditorSpec } from "../agents/auditor.js";
import { MAX_AGENT_MODEL_CALLS } from "../agents/run-agent.js";
import type { JsonObject } from "../json.js";
import type { ItemRuntime } from "../workflow/coordinator.js";
import { itemThreadId, type ItemContext } from "../workflow/step-runner.js";
import { acceptFixNode, correctNode } from "./correction.js";
import { decideNode, externalizeNode, sonarNode } from "./gate.js";
import { concludeNode, prepareNode, recheckNode, reissueNode } from "./nodes.js";
import { publishNode } from "./publish.js";
import type { GatekeeperDeps } from "./state.js";

export const GATEKEEPER_WORKFLOW_ID = "graveyard-shift-gatekeeper";

const TOOL = {
  prepare: "gk_prepare",
  recheck: "gk_recheck",
  reissue: "gk_reissue",
  publish: "gk_publish",
  sonar: "gk_sonar",
  decide: "gk_decide",
  correct: "gk_correct",
  accept_fix: "gk_accept_fix",
  reissue_fix: "gk_reissue_fix",
  publish_fix: "gk_publish_fix",
  sonar_fix: "gk_sonar_fix",
  decide_fix: "gk_decide_fix",
  externalize: "gk_externalize",
  conclude: "gk_conclude",
} as const;

type ToolKey = keyof typeof TOOL;

/** The edge condition: the step's tool result names the next node. */
function goes(next: string): { condition: { path: string; equals: string } } {
  return { condition: { path: "output.content.next", equals: next } };
}

/** A chain of steps that each continue only when their result says so, and otherwise fall back to `conclude`. */
const CHAIN: readonly (readonly [string, string])[] = [
  ["prepare", "recheck"],
  ["recheck", "reissue"],
  ["reissue", "publish"],
  ["publish", "sonar"],
  ["sonar", "decide"],
  ["decide", "externalize"],
  ["decide", "correct"],
  ["correct", "audit"],
  ["accept_fix", "reissue_fix"],
  ["reissue_fix", "publish_fix"],
  ["publish_fix", "sonar_fix"],
  ["sonar_fix", "decide_fix"],
  ["decide_fix", "externalize"],
];

const WITH_FALLBACK = ["prepare", "recheck", "reissue", "publish", "sonar", "decide", "correct", "accept_fix", "reissue_fix", "publish_fix", "sonar_fix", "decide_fix"];

export function buildGatekeeperWorkflow(): AgentWorkflow {
  const auditor = auditorSpec("unset");
  const tools = (Object.keys(TOOL) as ToolKey[]).map((key) => toolStep(key, TOOL[key]));
  return defineWorkflow({
    id: GATEKEEPER_WORKFLOW_ID,
    name: "Graveyard Shift Gatekeeper",
    steps: [inputStep("input"), ...tools.slice(0, 7), agentStep("audit", auditor, { inputFrom: "nodes.correct.content.auditPrompt" }), ...tools.slice(7), outputStep("output")],
    edges: [
      workflowEdge("input", "prepare"),
      ...CHAIN.map(([from, to]) => workflowEdge(from, to, goes(to))),
      ...WITH_FALLBACK.map((from) => workflowEdge(from, "conclude", { kind: "fallback" })),
      workflowEdge("audit", "accept_fix"),
      workflowEdge("externalize", "conclude"),
      workflowEdge("conclude", "output"),
    ],
  }).workflow;
}

type Body = (ctx: ItemContext, deps: GatekeeperDeps, input: JsonObject) => Promise<JsonObject>;

const BODIES: Record<ToolKey, Body> = {
  prepare: (c, d) => prepareNode(c, d),
  recheck: (c, d) => recheckNode(c, d),
  reissue: (c, d) => reissueNode(c, d, 1),
  publish: (c, d) => publishNode(c, d, 1),
  sonar: (c, d) => sonarNode(c, d, 1),
  decide: (c, d) => decideNode(c, d, 1),
  correct: (c, d) => correctNode(c, d),
  accept_fix: (c, d, input) => acceptFixNode(c, d, input),
  reissue_fix: (c, d) => reissueNode(c, d, 2),
  publish_fix: (c, d) => publishNode(c, d, 2),
  sonar_fix: (c, d) => sonarNode(c, d, 2),
  decide_fix: (c, d) => decideNode(c, d, 2),
  externalize: (c, d) => externalizeNode(c, d),
  conclude: (c, d) => concludeNode(c, d),
};

/** Steps that change something outside the process or the certificates. */
const MUTATING: ReadonlySet<ToolKey> = new Set<ToolKey>(["reissue", "publish", "accept_fix", "reissue_fix", "publish_fix", "externalize"]);

function registerTools(ctx: ItemContext, deps: GatekeeperDeps, registry: ToolRegistry): void {
  for (const key of Object.keys(TOOL) as ToolKey[]) {
    registry.register(
      tool({
        name: TOOL[key],
        description: `Gatekeeper step: ${key}. State comes from the ledger and artifacts.`,
        inputSchema: { type: "object", additionalProperties: true },
        annotations: { idempotent: true },
        mutating: MUTATING.has(key),
        execute: (input) => BODIES[key](ctx, deps, input),
      }),
    );
  }
}

function onWorkflowEvent(ctx: ItemContext) {
  const thread = itemThreadId(ctx);
  return (event: AgentWorkflowStreamEvent): void => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    const checkpoint = event.checkpoint;
    const inserted = ctx.ledger.saveCheckpoint(ctx.fence, thread, checkpoint.id, JSON.stringify(checkpoint));
    ctx.log.append(
      "checkpoint.saved",
      { checkpoint_id: checkpoint.id, phase: checkpoint.phase, superstep: checkpoint.superstep, step: checkpoint.completedNodeIds[checkpoint.completedNodeIds.length - 1] ?? null, inserted },
      ctx.item.id,
    );
  };
}

/** The runtime and runner of one class item: its durable Auditor provider and the Gatekeeper's tools. */
export function createGatekeeperRunner(ctx: ItemContext, deps: GatekeeperDeps): AgentWorkflowRunner {
  const tools = new ToolRegistry({ validateInput: true });
  registerTools(ctx, deps, tools);
  const providers = new ProviderRegistry().register(deps.providers(ctx.item.id).auditor);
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
  return new AgentWorkflowRunner({ runtime, journal: false, agents: [auditorSpec(deps.settings.auditorModel)], onEvent: onWorkflowEvent(ctx) });
}

/**
 * `reopened` holds the ids of finished items that `--retry-class` re-opened, `revalidated` those that `--revalidate-class`
 * re-opened; each starts again from its first node.
 */
export function gatekeeperRuntime(deps: GatekeeperDeps, reopened: Set<string> = new Set(), revalidated: Set<string> = new Set()): ItemRuntime {
  return {
    workflow: buildGatekeeperWorkflow(),
    createRunner: (ctx) => createGatekeeperRunner(ctx, deps),
    reopenFinished: (ctx) => {
      if (revalidated.delete(ctx.item.id)) return "re-opened by --revalidate-class";
      return reopened.delete(ctx.item.id) ? "re-opened by --retry-class" : undefined;
    },
  };
}
