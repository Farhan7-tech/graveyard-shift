/**
 * Money for the crew: the append-only cost ledger plus our own per-call table, kept in step.
 *
 * A reservation is written to our table first and to the cost ledger second, so a process killed between the two
 * leaves a row that can be told apart from a real reservation. Settling is idempotent in both places.
 */
import type { Agent, CostRecord, Provider } from "../contracts.js";
import { AGENTS } from "../contracts.js";
import { CostLedger, CostLedgerError, type CostSummary } from "../cost/ledger.js";
import type { DurableCostPort, UnknownCallContext } from "../agents/durable-provider.js";
import type { LogFields } from "../log/jsonl.js";
import type { OutcomesStore } from "./outcomes.js";

export type CrewLogFn = (event: string, fields: LogFields, item?: string) => void;

function asAgent(value: string): Agent {
  if (!(AGENTS as readonly string[]).includes(value)) throw new CostLedgerError(`unknown agent ${value}`);
  return value as Agent;
}

function providerOf(agent: Agent): Provider {
  return agent === "writer" ? "tirion" : "claude-cli";
}

export class CostRecorder implements DurableCostPort {
  readonly #ledger: CostLedger;
  readonly #store: OutcomesStore;
  readonly #log: CrewLogFn;

  constructor(ledger: CostLedger, store: OutcomesStore, log: CrewLogFn) {
    this.#ledger = ledger;
    this.#store = store;
    this.#log = log;
  }

  reserve(callId: string, worstCaseUsd: number, agent: string, item: string): void {
    asAgent(agent);
    this.#store.addReservation(callId, item, agent, worstCaseUsd);
    try {
      this.#ledger.reserve(callId, worstCaseUsd);
    } catch (error) {
      this.#store.closeReservation(callId, "released");
      throw error;
    }
    this.#log("cost.reserved", { call_id: callId, agent, usd: worstCaseUsd }, item);
  }

  isOpen(callId: string): boolean {
    return this.#store.reservation(callId)?.state === "open";
  }

  /** Gives back the reservation of a call that never started. */
  release(callId: string): void {
    const reservation = this.#store.reservation(callId);
    if (reservation?.state !== "open") return;
    try {
      this.#ledger.release(callId);
    } catch (error) {
      if (!(error instanceof CostLedgerError)) throw error;
    }
    this.#store.closeReservation(callId, "released");
    this.#log("cost.released", { call_id: callId, agent: reservation.agent, usd: reservation.amountUsd }, reservation.itemId);
  }

  settle(record: CostRecord): void {
    if (this.#store.hasCost(record.callId)) return;
    const reservation = this.#store.reservation(record.callId);
    if (reservation === undefined) {
      throw new CostLedgerError(`call ${record.callId} has no reservation of ours; reserve before spending`);
    }
    let overshoot = 0;
    if (reservation.state === "open") {
      try {
        overshoot = this.#ledger.settle(record);
      } catch (error) {
        // The ledger already holds the entry when an earlier settle was cut short after its own commit.
        if (!(error instanceof CostLedgerError) || !error.message.includes("no open reservation")) throw error;
      }
    }
    const charged = record.costUsd ?? reservation.amountUsd;
    this.#store.recordCost({ callId: record.callId, itemId: record.item, agent: record.agent, costUsd: record.costUsd, chargedUsd: charged });
    this.#store.closeReservation(record.callId, "settled");
    this.#log(
      "cost.recorded",
      {
        call_id: record.callId,
        agent: record.agent,
        cost_usd: record.costUsd,
        cost_source: record.costSource,
        charged_usd: charged,
        unknown: record.costUsd === null,
        outcome: record.outcome,
      },
      record.item,
    );
    if (overshoot > 0) {
      this.#log(
        "cost.overshoot",
        {
          level: "warning",
          call_id: record.callId,
          agent: record.agent,
          reserved_usd: reservation.amountUsd,
          charged_usd: charged,
          overshoot_usd: overshoot,
          note: "the call cost more than its reservation; the amount is spent and counts against the limit",
        },
        record.item,
      );
    }
  }

  /**
   * Model-call reservations still open, for the start-up reconciliation. The Writer's are not listed: its step settles
   * them itself, next to the attempt that holds the evidence.
   */
  openReservations(): { readonly callId: string; readonly agent: string; readonly item: string }[] {
    return this.#store.openReservations().filter((r) => r.agent !== "writer").map((r) => ({ callId: r.callId, agent: r.agent, item: r.itemId }));
  }

  settleUnknown(callId: string, context: UnknownCallContext): void {
    const reservation = this.#store.reservation(callId);
    if (reservation?.state !== "open") return;
    const agent = asAgent(context.agent);
    const now = new Date().toISOString();
    this.settle({
      callId,
      agent,
      item: context.item,
      provider: providerOf(agent),
      configuredModel: context.model,
      servedModels: [],
      sessionId: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
      costSource: "unknown",
      startedAt: context.startedAt,
      finishedAt: now,
      outcome: "error",
    });
  }

  summary(): CostSummary {
    return this.#ledger.summary();
  }

  /** Spent plus reserved, against the limit. */
  remainingUsd(): number {
    return this.#ledger.summary().remainingUsd;
  }
}
