import type { LogRecord } from "../../src/log/jsonl.js";
import type { CostEntry, MeasureInput, StartFacts } from "../../scripts/lib/crew-measure.js";

/**
 * A recorded run log of the crew drill, written by hand from the real event shapes of src/pipeline: four coordinator
 * processes (runs a-d), killed at baseline:after-effect, writer:after-effect and certify:before-effect, the fourth
 * finishing with an accepted item.
 */
export const BASE = "wi_baseline";
export const ITEM = "wi_item0001";
export const REF = "refs/heads/graveyard/camp/ISBNValidator-item0001";
export const HASH = "a".repeat(64);

let clock = 0;

function at(): string {
  clock += 1000;
  return new Date(Date.UTC(2026, 4, 17, 12, 0, 0) + clock).toISOString();
}

export function rec(run: string, event: string, fields: Record<string, unknown> = {}, item?: string): LogRecord {
  return { ts: at(), run_id: run, campaign: "camp", ...(item === undefined ? {} : { item }), event, ...fields };
}

const phases = ["original", "suite", "pit"];

function runA(): LogRecord[] {
  return [
    rec("a", "campaign.started", { pid: 100 }),
    rec("a", "step.executed", { step: "baseline", attempt: 1, pid: 100 }, BASE),
    rec("a", "drill.hold", { step: "baseline", point: "after-effect", item_key: "baseline", pid: 100 }, BASE),
  ];
}

function runB(): LogRecord[] {
  return [
    rec("b", "campaign.started", { pid: 200 }),
    rec("b", "attempt.recovered", { step: "baseline", attempt: 1 }, BASE),
    rec("b", "item.started", { key: "cluster" }, ITEM),
    rec("b", "model.started", { agent: "triager", key: "k1triager000" }, ITEM),
    rec("b", "model.completed", { agent: "triager", key: "k1triager000", call_id: "call-t1" }, ITEM),
    rec("b", "cost.recorded", { call_id: "call-t1", agent: "triager", charged_usd: 0.1, cost_source: "provider_reported" }, ITEM),
    rec("b", "step.executed", { step: "writer-r1", attempt: 1, pid: 200 }, ITEM),
    rec("b", "writer.started", { round: 1, call_id: "writer:wi_item0001:r1:a1" }, ITEM),
    rec("b", "drill.hold", { step: "writer", point: "after-effect", item_key: "cluster", pid: 200 }, ITEM),
  ];
}

function runC(): LogRecord[] {
  return [
    rec("c", "campaign.started", { pid: 300 }),
    rec("c", "model.reused", { agent: "triager", key: "k1triager000", call_id: "call-t1" }, ITEM),
    rec("c", "attempt.recovered", { step: "writer-r1", attempt: 1 }, ITEM),
    rec("c", "cost.recorded", { call_id: "writer:wi_item0001:r1:a1", agent: "writer", charged_usd: 0.12, cost_source: "local_estimate" }, ITEM),
    rec("c", "writer.adopted", { round: 1, attempt: 1, session: "sess-1" }, ITEM),
    ...phases.flatMap((p) => [
      rec("c", "step.executed", { step: `verify-r1-${p}`, attempt: 1, pid: 300 }, ITEM),
      rec("c", "step.completed", { step: `verify-r1-${p}`, attempt: 1 }, ITEM),
    ]),
    rec("c", "model.started", { agent: "auditor", key: "k2auditor000" }, ITEM),
    rec("c", "model.completed", { agent: "auditor", key: "k2auditor000", call_id: "call-a1" }, ITEM),
    rec("c", "cost.recorded", { call_id: "call-a1", agent: "auditor", charged_usd: 0.2, cost_source: "provider_reported" }, ITEM),
    rec("c", "step.executed", { step: "certify", attempt: 1, pid: 300 }, ITEM),
    rec("c", "drill.hold", { step: "certify", point: "before-effect", item_key: "cluster", pid: 300 }, ITEM),
  ];
}

function runD(): LogRecord[] {
  return [
    rec("d", "campaign.started", { pid: 400 }),
    rec("d", "item.resumed", { key: "cluster", phase: "write_verify", superstep: 4 }, ITEM),
    rec("d", "step.executed", { step: "certify", attempt: 2, pid: 400 }, ITEM),
    rec("d", "effect.created", { kind: "git-ref", ref: REF, commit: "c0mm1t" }, ITEM),
    rec("d", "certificate.created", { id: "cert-1", commit: "c0mm1t" }, ITEM),
    rec("d", "step.completed", { step: "certify", attempt: 2 }, ITEM),
    rec("d", "item.disposition", { disposition: "accepted", reasons: [], rounds: 1, commit: "c0mm1t" }, ITEM),
    rec("d", "item.completed", { key: "cluster" }, ITEM),
    rec("d", "campaign.finished", { counts: { completed: 2 } }),
  ];
}

export function passingLog(): LogRecord[] {
  clock = 0;
  return [...runA(), ...runB(), ...runC(), ...runD()];
}

function start(index: number, hold: string | null, pid: number, killed: boolean): StartFacts {
  return {
    index,
    hold,
    pid,
    spawnedAt: `2026-05-17T12:0${index}:00.000Z`,
    holdAt: killed ? `2026-05-17T12:0${index}:30.000Z` : null,
    killSentAt: killed ? `2026-05-17T12:0${index}:31.000Z` : null,
    killConfirmedAt: killed ? `2026-05-17T12:0${index}:32.000Z` : null,
    confirmedDead: killed,
    exitCode: killed ? 1 : 0,
    exitedAt: `2026-05-17T12:0${index}:40.000Z`,
  };
}

const COSTS: CostEntry[] = [
  { callId: "call-t1", agent: "triager", chargedUsd: 0.1, costSource: "provider_reported" },
  { callId: "writer:wi_item0001:r1:a1", agent: "writer", chargedUsd: 0.12, costSource: "local_estimate" },
  { callId: "call-a1", agent: "auditor", chargedUsd: 0.2, costSource: "provider_reported" },
];

export function passingInput(): MeasureInput {
  return {
    records: passingLog(),
    starts: [
      start(1, "baseline:after-effect", 100, true),
      start(2, "writer:after-effect", 200, true),
      start(3, "certify:before-effect", 300, true),
      start(4, null, 400, false),
    ],
    baseline: { hashAtKill: HASH, hashFinal: HASH, recordedFinal: HASH, attempts: 1 },
    costsBeforeLastRestart: COSTS,
    costsFinal: COSTS,
    modelCalls: [
      { requestKey: "k1".repeat(32), callId: "call-t1", agent: "triager", status: "completed" },
      { requestKey: "k2".repeat(32), callId: "call-a1", agent: "auditor", status: "completed" },
    ],
    attempts: [
      { itemId: BASE, step: "baseline", attempt: 1, status: "completed" },
      { itemId: ITEM, step: "writer-r1", attempt: 1, status: "completed" },
      ...phases.map((p) => ({ itemId: ITEM, step: `verify-r1-${p}`, attempt: 1, status: "completed" })),
      { itemId: ITEM, step: "certify", attempt: 1, status: "unknown" },
      { itemId: ITEM, step: "certify", attempt: 2, status: "completed" },
    ],
    workItems: [
      { id: BASE, key: "baseline", status: "completed" },
      { id: ITEM, key: "cluster", status: "completed" },
    ],
    dispositions: [{ itemId: ITEM, disposition: "accepted", commit: "c0mm1t" }],
    certificates: { dirs: [ITEM], ids: ["cert-1"] },
    git: { refs: [{ name: REF, commit: "c0mm1t" }], commitsAhead: { [REF]: 1 }, treeClean: true, treeStatus: "", headBefore: "b4se", headAfter: "b4se" },
    containers: [],
  };
}

export { COSTS };
