/**
 * A model provider that never pays twice for the same question.
 *
 * Every call is identified by a request key: the SHA-256 of the agent id, the work item, the model, the messages
 * (role, content, tool calls), the offered tools and the answer schema. Before the inner provider is called:
 *
 *  - a stored response to an identical earlier call is returned ("model.reused") and nothing is spent;
 *  - otherwise the call is stored as started ("model.started"), the budget is reserved by the inner provider's
 *    `reserve` hook, the call is made, and the response and its CostRecord are stored in one transaction before the
 *    cost is settled ("model.completed").
 *
 * A call left "started" by a process that died has an unknown outcome: it is logged ("model.outcome_unknown"), its
 * reservation is kept and charged in full (the cost is recorded as unknown, never as zero), and one new call is allowed.
 * A response that was stored but whose cost was not yet settled is settled on the next start ("model.cost_settled").
 */
import type { JsonObject, Message, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { CostRecord } from "../contracts.js";
import type { LogFields } from "../log/jsonl.js";
import { EXPECTED_CLI_TURNS } from "./claude-cli-provider.js";
import { canonicalJson, sha256Hex } from "../store/ids.js";

export interface StoredModelCall {
  readonly rowId: number;
  readonly requestKey: string;
  readonly agent: string;
  readonly item: string;
  readonly model: string;
  /** Set once the inner provider reserved budget for the call. */
  readonly callId: string | null;
  readonly status: "started" | "completed" | "failed" | "unknown";
  readonly response: ModelResponse | null;
  readonly cost: CostRecord | null;
}

/** Durable storage of model calls. One transaction per method. */
export interface ModelCallStore {
  completedFor(requestKey: string): StoredModelCall | undefined;
  startedFor(requestKey: string): StoredModelCall[];
  allStarted(): StoredModelCall[];
  allCompleted(): StoredModelCall[];
  begin(requestKey: string, meta: { readonly agent: string; readonly item: string; readonly model: string }): number;
  attachCall(rowId: number, callId: string): void;
  /** Stores the response together with its cost record, atomically. */
  complete(rowId: number, response: ModelResponse, cost: CostRecord | null): void;
  fail(rowId: number, cost: CostRecord | null): void;
  markUnknown(rowId: number): void;
}

export interface DurableCostPort {
  reserve(callId: string, worstCaseUsd: number, agent: string, item: string): void;
  /** Settles a call with its record. Settling a call twice changes nothing. */
  settle(record: CostRecord): void;
  /** True while the call's reservation is still open. */
  isOpen(callId: string): boolean;
  /** Closes an open reservation as an unknown cost, charged in full. Does nothing when none is open. */
  settleUnknown(callId: string, context: UnknownCallContext): void;
  /** Reservations that are still open, with the agent and item they were made for. */
  openReservations?(): readonly { readonly callId: string; readonly agent: string; readonly item: string }[];
}

export interface UnknownCallContext {
  readonly agent: string;
  readonly item: string;
  readonly model: string;
  readonly startedAt: string;
}

/** What the inner provider is given: its budget reservation and cost report go through the durable layer. */
export interface ProviderHooks {
  readonly reserve: (callId: string, worstCaseUsd: number) => void;
  readonly onCost: (record: CostRecord) => void;
}

export interface DurableProviderOptions {
  /** Builds the real provider around the hooks. Its `id` is the model. */
  readonly createInner: (hooks: ProviderHooks) => ModelProvider;
  readonly store: ModelCallStore;
  readonly costs: DurableCostPort;
  readonly log: (event: string, fields: LogFields) => void;
  /** Final-answer schema of each agent served, by agent id; part of the request key. */
  readonly finalSchemas?: Readonly<Record<string, JsonObject>> | undefined;
  /** Work item used when the run's metadata names none. */
  readonly item?: string | undefined;
  readonly now?: () => Date;
}

function messageForKey(message: Message): unknown {
  return {
    role: message.role,
    content: message.content,
    ...(message.name === undefined ? {} : { name: message.name }),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolCalls === undefined
      ? {}
      : { toolCalls: message.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) }),
  };
}

function itemOf(request: ModelRequest, fallback: string | undefined): string {
  const fromRun = request.metadata?.["item"];
  const item = typeof fromRun === "string" && fromRun !== "" ? fromRun : fallback;
  if (item === undefined || item === "") {
    throw new Error("No work item is named: set run metadata `item` or the durable provider's `item` option.");
  }
  return item;
}

/** The request key of a call: SHA-256 over agent id, work item, model, messages, tools and answer schema. */
export function requestKeyOf(request: ModelRequest, model: string, item: string, finalSchema: JsonObject | undefined): string {
  return sha256Hex(
    canonicalJson({
      agent: request.agent.id,
      item,
      model,
      messages: request.messages.map(messageForKey),
      tools: request.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      toolChoice: request.toolChoice ?? null,
      schema: finalSchema ?? null,
    }),
  );
}

/**
 * Settles what a dead process left behind: stored responses whose cost was not yet settled, and calls that never
 * finished. Safe to run at every start; it is also run by the provider for the request it is about to make.
 */
export function reconcileModelCalls(
  store: ModelCallStore,
  costs: DurableCostPort,
  log: (event: string, fields: LogFields) => void,
  now: () => Date = () => new Date(),
): void {
  for (const call of store.allCompleted()) {
    if (call.callId !== null && call.cost !== null && costs.isOpen(call.callId)) {
      costs.settle(call.cost);
      log("model.cost_settled", { call_id: call.callId, key: call.requestKey.slice(0, 12), reason: "response stored, settlement was missing" });
    }
  }
  for (const call of store.allStarted()) {
    markUnknownCall(store, costs, log, call, now());
  }
  settleOrphanReservations(costs, log, now());
}

/**
 * At a start nothing is in flight, so a reservation that is still open after the steps above belongs to no live call:
 * a process died between writing the reservation and attaching its call id, or a call finished without a cost. Its
 * cost is unknown, so the full reservation is charged and the reservation is closed.
 */
function settleOrphanReservations(costs: DurableCostPort, log: (event: string, fields: LogFields) => void, now: Date): void {
  for (const open of costs.openReservations?.() ?? []) {
    costs.settleUnknown(open.callId, { agent: open.agent, item: open.item, model: "unknown", startedAt: now.toISOString() });
    log("model.reservation_reconciled", {
      call_id: open.callId,
      agent: open.agent,
      reservation_kept_as_charged: true,
      note: "a reservation without a finished call was left open by a dead process; its cost is unknown, the reservation counts as spent",
    });
  }
}

function markUnknownCall(
  store: ModelCallStore,
  costs: DurableCostPort,
  log: (event: string, fields: LogFields) => void,
  call: StoredModelCall,
  now: Date,
): void {
  const charged = call.callId !== null && costs.isOpen(call.callId);
  if (charged && call.callId !== null) {
    costs.settleUnknown(call.callId, { agent: call.agent, item: call.item, model: call.model, startedAt: now.toISOString() });
  }
  store.markUnknown(call.rowId);
  log("model.outcome_unknown", {
    call_id: call.callId,
    agent: call.agent,
    key: call.requestKey.slice(0, 12),
    reservation_kept_as_charged: charged,
    note: "the process that made this call died; its outcome and cost are unknown, the reservation counts as spent",
  });
}

/** Reads the cost the inner provider reported; a function so the compiler does not assume it is still null. */
function currentCost(state: { readonly cost: CostRecord | null }): CostRecord | null {
  return state.cost;
}

export function createDurableProvider(options: DurableProviderOptions): ModelProvider {
  const now = options.now ?? ((): Date => new Date());
  let busy = false;
  const state: { rowId: number | null; callId: string | null; cost: CostRecord | null; agent: string; item: string } = {
    rowId: null,
    callId: null,
    cost: null,
    agent: "",
    item: "",
  };
  const hooks: ProviderHooks = {
    reserve: (callId, worstCaseUsd) => {
      // The call id is stored first: a crash after the reservation then finds the call, and its reservation is charged.
      if (state.rowId !== null) options.store.attachCall(state.rowId, callId);
      options.costs.reserve(callId, worstCaseUsd, state.agent, state.item);
      state.callId = callId;
    },
    onCost: (record) => {
      state.cost = record;
    },
  };
  const inner = options.createInner(hooks);
  const model = inner.id;

  async function generate(request: ModelRequest): Promise<ModelResponse> {
    const item = itemOf(request, options.item);
    const agent = request.agent.id;
    const key = requestKeyOf(request, model, item, options.finalSchemas?.[agent]);
    const done = options.store.completedFor(key);
    if (done !== undefined && done.response !== null) {
      options.log("model.reused", { agent, key: key.slice(0, 12), call_id: done.callId, cost_usd: done.cost?.costUsd ?? null });
      return done.response;
    }
    for (const left of options.store.startedFor(key)) {
      markUnknownCall(options.store, options.costs, options.log, left, now());
    }
    if (busy) throw new Error("The durable provider runs one call at a time.");
    busy = true;
    try {
      return await callInner(request, key, agent, item);
    } finally {
      busy = false;
    }
  }

  async function callInner(request: ModelRequest, key: string, agent: string, item: string): Promise<ModelResponse> {
    state.agent = agent;
    state.item = item;
    state.callId = null;
    state.cost = null;
    state.rowId = options.store.begin(key, { agent, item, model });
    const rowId = state.rowId;
    options.log("model.started", { agent, model, key: key.slice(0, 12) });
    let response: ModelResponse;
    try {
      response = await inner.generate(request);
    } catch (error) {
      const cost = currentCost(state);
      options.store.fail(rowId, cost);
      if (cost !== null) options.costs.settle(cost);
      options.log("model.failed", {
        agent,
        key: key.slice(0, 12),
        call_id: state.callId,
        cost_usd: cost?.costUsd ?? null,
        outcome: cost?.outcome ?? null,
        error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
      });
      throw error;
    }
    const cost = currentCost(state);
    options.store.complete(rowId, response, cost);
    if (cost !== null) options.costs.settle(cost);
    const turns = response.metadata?.["numTurns"];
    options.log("model.completed", {
      agent,
      model,
      key: key.slice(0, 12),
      call_id: state.callId,
      cost_usd: cost?.costUsd ?? null,
      cost_source: cost?.costSource ?? null,
      ...(typeof turns === "number" ? { num_turns: turns } : {}),
    });
    if (typeof turns === "number" && response.metadata?.["nativeToolAttempt"] === true) {
      options.log("model.native_tool_attempt", {
        level: "warning",
        agent,
        key: key.slice(0, 12),
        call_id: state.callId,
        num_turns: turns,
        expected_turns: EXPECTED_CLI_TURNS,
        note: "the CLI made more turns than the answer schema needs: the model most likely tried a native tool that does not exist here",
      });
    }
    return response;
  }

  return Object.create(inner, { generate: { value: generate } }) as ModelProvider;
}
