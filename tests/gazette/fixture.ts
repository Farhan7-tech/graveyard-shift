import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCertificate, writeCertificate } from "../../src/certificate/certificate.js";
import type { AuditVerdict, CostRecord, Disposition, MutationRef } from "../../src/contracts.js";
import { CostLedger } from "../../src/cost/ledger.js";
import { JsonlLog, type LogFields } from "../../src/log/jsonl.js";
import { OutcomesStore, type AgentCosts, type ItemDisposition } from "../../src/pipeline/outcomes.js";
import { Ledger, type Fence } from "../../src/store/ledger.js";
import { makeCosts, makeInput, makeInputWithAdditional, ADDITIONAL_MUTATION, CLAIMED_MUTATION, FINAL_COMMIT, REMAINING_MUTATION } from "../certificate/fixture.js";

export const CAMPAIGN = "camp-1";

/** A mutation of its own cluster, with a made-up but unique key. */
export function extraRef(n: number, method = "isNegative"): MutationRef {
  return { ...ADDITIONAL_MUTATION, key: String(n).padStart(64, "0"), displayId: String(n).padStart(10, "0"), method, line: 100 + n };
}

export interface ItemSpec {
  readonly itemId: string;
  readonly clusterId: string;
  readonly disposition: ItemDisposition;
  readonly reasons?: readonly string[];
  readonly commit?: string | null;
  readonly costs?: Record<string, AgentCosts>;
  readonly className?: string;
}

export interface CertificateOptions {
  /** Directory name under certificates/; the item id when omitted. */
  readonly dir?: string;
  /** The final candidate commit; the certificate fixture's when omitted. */
  readonly commit?: string;
  /** A certificate that also kills a survivor outside its cluster. */
  readonly additional?: boolean;
  /** A recorded SonarQube OK result for the exact commit: the certificate is final instead of provisional. */
  readonly final?: boolean;
}

export interface LogEvent {
  readonly at: string;
  readonly event: string;
  readonly fields?: LogFields;
  readonly item?: string;
}

export function auditOf(disposition: Disposition, explanation: string): AuditVerdict {
  return {
    candidateSha256: "a".repeat(64),
    model: "auditor-model-x",
    assertions: [
      {
        assertionId: "a1",
        line: 12,
        code: 'assertTrue(new Calc().atLeastTen(9)); // <b>"quoted"</b>',
        expected: "true",
        quotes: [{ sourceId: "src-1", quote: "at least 10", location: "line 1", verified: false, sourceKind: "javadoc" }],
        explanation,
        disposition,
        unsourcedFacts: [],
      },
    ],
    overall: disposition,
    failClosedReason: null,
    label: "llm-judgement",
  };
}

/** Builds a crew state directory with the real stores, so the Gazette reads what the crew would have written. */
export class StateBuilder {
  readonly dir: string;
  readonly store: OutcomesStore;
  readonly ledger: Ledger;
  readonly fence: Fence;
  costs: CostLedger | null = null;

  constructor(dir: string, limitUsd = 10, withCostLedger = true) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.ledger = Ledger.open(join(dir, "ledger.sqlite"));
    this.ledger.ensureCampaign(CAMPAIGN);
    const lease = this.ledger.acquireLease(CAMPAIGN, "test-owner", 600_000);
    if (lease === undefined) throw new Error("no lease");
    this.fence = { campaignId: lease.campaignId, token: lease.token };
    this.store = OutcomesStore.open(join(dir, "ledger.sqlite"));
    if (withCostLedger) this.costs = CostLedger.open(join(dir, "cost.sqlite"), { limitUsd });
    writeFileSync(join(dir, "crew-config.json"), JSON.stringify({ campaign: CAMPAIGN, limitUsd, openingUsd: 0, maxRounds: 3, triagerModel: "triager-model", auditorModel: "auditor-model-x" }));
  }

  registerCluster(clusterId: string, refs: readonly MutationRef[]): void {
    this.store.registerMutations(CAMPAIGN, clusterId, refs);
  }

  recordItem(spec: ItemSpec): void {
    this.store.recordItem(CAMPAIGN, {
      itemId: spec.itemId,
      clusterId: spec.clusterId,
      className: spec.className ?? "org.example.Calc",
      disposition: spec.disposition,
      reasons: spec.reasons ?? [],
      rounds: 1,
      commit: spec.commit ?? null,
      startedAt: "2026-05-01T10:00:00.000Z",
      finishedAt: "2026-05-01T10:05:00.000Z",
      seconds: 300,
      costs: spec.costs ?? {},
    });
  }

  /** One writer call (local estimate) and one auditor call (cost unknown), in the cost ledger and the outcomes store. */
  spend(itemId: string): void {
    if (this.costs === null) return;
    const [writer, auditor] = makeCosts() as [CostRecord, CostRecord];
    this.costs.reserve("c1", 0.5);
    this.costs.settle({ ...writer, callId: "c1", item: itemId });
    this.costs.reserve("c2", 0.75);
    this.costs.settle({ ...auditor, callId: "c2", item: itemId });
    this.store.recordCost({ callId: "c1", itemId, agent: "writer", costUsd: 0.25, chargedUsd: 0.25 });
    this.store.recordCost({ callId: "c2", itemId, agent: "auditor", costUsd: null, chargedUsd: 0.75 });
  }

  park(key: string): string {
    const { item } = this.ledger.enqueue(this.fence, key, {});
    this.ledger.setItemStatus(this.fence, item.id, "parked");
    return item.id;
  }

  writeAudit(itemId: string, audit: AuditVerdict): void {
    const dir = join(this.dir, "artifacts", itemId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "audit.json"), JSON.stringify(audit));
  }

  writeCertificateFor(itemId: string, options: CertificateOptions = {}): string {
    const commit = options.commit ?? FINAL_COMMIT;
    const external = options.final === true ? { state: "recorded" as const, sonarProject: "calc", pullRequest: 7, analysis: "AX1", head: commit, status: "OK", checkedAt: "2026-05-01T12:20:00.000Z", url: null } : undefined;
    const overrides = { campaign: CAMPAIGN, item: itemId, finalCandidateCommit: commit, ...(external === undefined ? {} : { external }) };
    const built = buildCertificate(options.additional === true ? makeInputWithAdditional(overrides) : makeInput(overrides));
    writeCertificate(join(this.dir, "certificates", options.dir ?? itemId), built);
    return built.certificateId;
  }

  /** An accepted test of `itemId` in `testPath`; several items may extend one path. */
  addAccepted(itemId: string, testPath: string, className = "org.example.Calc"): void {
    this.store.addAcceptedTest(CAMPAIGN, { itemId, className, commit: "b".repeat(40), testPath, contentSha256: "c".repeat(64) });
  }

  writeGatekeeper(content: unknown): void {
    mkdirSync(join(this.dir, "gatekeeper"), { recursive: true });
    writeFileSync(join(this.dir, "gatekeeper", "summary.json"), typeof content === "string" ? content : JSON.stringify(content));
  }

  /** Writes run.jsonl with the given runs; each run has its own run id and its events carry fixed times. */
  writeLog(runs: readonly { readonly runId: string; readonly events: readonly LogEvent[] }[]): void {
    for (const run of runs) {
      let at = "";
      const log = new JsonlLog(join(this.dir, "run.jsonl"), { runId: run.runId, campaign: CAMPAIGN, now: () => new Date(at) });
      for (const e of run.events) {
        at = e.at;
        log.append(e.event, e.fields ?? {}, e.item);
      }
      log.close();
    }
  }

  close(): void {
    this.costs?.close();
    this.store.close();
    this.ledger.close();
  }
}

export { CLAIMED_MUTATION, REMAINING_MUTATION, ADDITIONAL_MUTATION };

export const KILLING_TEST = "org.example.CalcGraveyardTest.boundary(org.example.CalcGraveyardTest)";

/** A state with one accepted test (with its certificate), one held, one suspected bug, one deferred and one parked cluster. */
export function populate(b: StateBuilder): { readonly acceptedItem: string; readonly certificateId: string; readonly parkedItem: string } {
  const acceptedItem = "wi_accepted";
  b.registerCluster("cluster-1", [CLAIMED_MUTATION, REMAINING_MUTATION]);
  b.registerCluster("cluster-2", [extraRef(2)]);
  b.registerCluster("cluster-3", [extraRef(3)]);
  b.registerCluster("cluster-4", [extraRef(4)]);
  b.registerCluster("cluster-5", [extraRef(5)]);
  b.store.markKilled(CAMPAIGN, CLAIMED_MUTATION.key, acceptedItem, KILLING_TEST, "b".repeat(40));
  b.store.markUnresolved(CAMPAIGN, REMAINING_MUTATION.key);
  b.recordItem({
    itemId: acceptedItem,
    clusterId: "cluster-1",
    disposition: "accepted",
    commit: "b".repeat(40),
    costs: { writer: { calls: 1, knownUsd: 0.25, unknownCalls: 0, chargedUsd: 0.25 }, auditor: { calls: 1, knownUsd: 0, unknownCalls: 1, chargedUsd: 0.75 } },
  });
  b.store.addAcceptedTest(CAMPAIGN, { itemId: acceptedItem, className: "org.example.Calc", commit: "b".repeat(40), testPath: "src/test/java/org/example/CalcGraveyardTest.java", contentSha256: "c".repeat(64) });
  b.spend(acceptedItem);
  b.recordItem({ itemId: "wi_held", clusterId: "cluster-2", disposition: "held_unsupported", reasons: ["a1 line 12 UNSUPPORTED: no source"] });
  b.writeAudit("wi_held", auditOf("UNSUPPORTED", "The Javadoc <script>alert(1)</script> never says this."));
  b.recordItem({ itemId: "wi_bug", clusterId: "cluster-3", disposition: "suspected_bug", reasons: ["a1 line 12 CONTRADICTS: the doc says otherwise"] });
  b.writeAudit("wi_bug", auditOf("CONTRADICTS", "The Javadoc says nine is rejected, the code accepts it."));
  b.recordItem({ itemId: "wi_deferred", clusterId: "cluster-4", disposition: "deferred", reasons: ["no documented contract <b>here</b>"] });
  const parkedItem = b.park("cluster-5");
  const certificateId = b.writeCertificateFor(acceptedItem);
  return { acceptedItem, certificateId, parkedItem };
}

/** Two coordinator runs: the first was killed after a Writer step, the second resumed the item and finished. */
export function twoRuns(parkedItem: string): readonly { readonly runId: string; readonly events: readonly LogEvent[] }[] {
  return [
  {
    runId: "run_a",
    events: [
      { at: "2026-05-01T10:00:00.000Z", event: "campaign.started", fields: { pid: 1 } },
      { at: "2026-05-01T10:00:01.000Z", event: "item.started", fields: { key: "cluster-1" }, item: "wi_accepted" },
      { at: "2026-05-01T10:00:01.000Z", event: "step.executed", fields: { step: "scout", attempt: 1 }, item: "wi_accepted" },
      { at: "2026-05-01T10:00:03.500Z", event: "step.completed", fields: { step: "scout", attempt: 1 }, item: "wi_accepted" },
      { at: "2026-05-01T10:00:03.500Z", event: "route.chosen", fields: { from: "scout", to: "triage", reason: "1 mutation left" }, item: "wi_accepted" },
      { at: "2026-05-01T10:00:04.000Z", event: "step.executed", fields: { step: "write_verify", attempt: 1 }, item: "wi_accepted" },
    ],
  },
  {
    runId: "run_b",
    events: [
      { at: "2026-05-01T10:10:00.000Z", event: "campaign.started", fields: { pid: 2 } },
      { at: "2026-05-01T10:10:00.100Z", event: "attempt.unknown", fields: { step: "write_verify", attempt: 1 }, item: "wi_accepted" },
      { at: "2026-05-01T10:10:00.200Z", event: "item.resumed", fields: { key: "cluster-1" }, item: "wi_accepted" },
      { at: "2026-05-01T10:10:01.000Z", event: "step.executed", fields: { step: "write_verify", attempt: 2 }, item: "wi_accepted" },
      { at: "2026-05-01T10:12:01.000Z", event: "step.completed", fields: { step: "write_verify", attempt: 2 }, item: "wi_accepted" },
      { at: "2026-05-01T10:12:02.000Z", event: "item.parked", fields: { key: "cluster-5", reason: "ref conflict <i>x</i>" }, item: parkedItem },
      { at: "2026-05-01T10:12:03.000Z", event: "model.native_tool_attempt", fields: { agent: "triager", num_turns: 4, expected_turns: 1 }, item: "wi_accepted" },
      { at: "2026-05-01T12:00:00.000Z", event: "campaign.finished", fields: { counts: {} } },
    ],
  },
  ];
}

export const GATEKEEPER_SUMMARY = {
  schema: "gs.gatekeeper.v1",
  campaign: CAMPAIGN,
  generatedAt: "2026-05-01T12:30:00.000Z",
  classes: [
    {
      class: "org.example.Calc",
      branch: "graveyard/camp-1/Calc",
      head: "b".repeat(40),
      pr: { number: 7, url: "https://github.com/example/calc/pull/7" },
      sonar: { status: "OK", analysisDate: "2026-05-01T12:20:00.000Z", url: "https://sonar.example/dashboard?id=calc&pullRequest=7" },
      correctionRounds: 1,
      blocker: null,
      certificates: [{ id: "f".repeat(64), current: false, supersedes: null }],
    },
  ],
};
