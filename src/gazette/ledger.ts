/** The ledger (cost), the agent timeline, the certificate list and the notes. */
import type { AgentCosts, ItemRecord } from "../pipeline/outcomes.js";
import type { CertificateStatus, StateCertificate } from "./certificates.js";
import { BASELINE_ITEM_KEY } from "../pipeline/baseline-step.js";
import { workItemId } from "../store/ids.js";
import { code, link, paragraph, table, type Block, type Cell, type Section } from "./doc.js";
import { clip, duration, plural, quotientNumber, quotientUsd, stamp, usd } from "./format.js";
import type { BuildContext } from "./front.js";
import type { ItemTimeline } from "./run-log.js";
import { certificateHref, verifyCommand } from "./themed.js";

// ---------------------------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------------------------

const WRITER = "writer";

function agentBasis(agent: string): string {
  return agent === WRITER ? "local estimate by Tirion" : "reported by the provider";
}

function agentRows(ctx: BuildContext): Cell[][] {
  return Object.entries(ctx.data.report.cost.perAgent).map(([agent, b]) => [agent, String(b.calls), usd(b.knownUsd), String(b.unknownCalls), usd(b.chargedUsd), agentBasis(agent)]);
}

function knownOf(costs: Readonly<Record<string, AgentCosts>>, writer: boolean): number {
  return Object.entries(costs)
    .filter(([agent]) => (agent === WRITER) === writer)
    .reduce((sum, [, b]) => sum + b.knownUsd, 0);
}

function chargedOf(costs: Readonly<Record<string, AgentCosts>>): number {
  return Object.values(costs).reduce((sum, b) => sum + b.chargedUsd, 0);
}

function clusterCostRow(ctx: BuildContext, item: ItemRecord): Cell[] {
  return [
    ctx.lookup.clusterLabel(item.clusterId),
    item.disposition.replaceAll("_", " "),
    usd(knownOf(item.costs, true)),
    usd(knownOf(item.costs, false)),
    usd(chargedOf(item.costs)),
    duration(item.seconds),
  ];
}

function budgetFacts(ctx: BuildContext): Block[] {
  const b = ctx.data.report.budget;
  if (b === null) return [paragraph("Budget: unknown, the state holds no cost ledger.")];
  return [
    {
      kind: "facts",
      items: [
        { label: "Limit", value: usd(b.limitUsd, 2) },
        { label: "Opening balance (spend before this campaign)", value: usd(b.openingUsd, 2) },
        { label: "Spent", value: usd(b.spentUsd, 4) },
        { label: "Remaining", value: usd(b.remainingUsd, 4) },
      ],
    },
  ];
}

export function ledgerSection(ctx: BuildContext): Section {
  const { report, config } = ctx.data;
  const cost = report.cost;
  const models = [config.triagerModel === null ? null : `Triager ${config.triagerModel}`, config.auditorModel === null ? null : `Auditor ${config.auditorModel}`].filter((m): m is string => m !== null);
  const blocks: Block[] = [
    ...budgetFacts(ctx),
    {
      kind: "facts",
      items: [
        { label: "Total charged", value: `${usd(cost.totalChargedUsd)} (known costs plus the full reservation of each call whose cost is unknown)` },
        { label: "Writer, local estimate by Tirion", value: usd(cost.writerLocalEstimateUsd) },
        { label: "Triager and Auditor, reported by the provider", value: usd(cost.agentsProviderReportedUsd) },
        { label: "Calls with unknown cost", value: String(cost.unknownCostCalls) },
        { label: "Per attempted cluster", value: quotientUsd(cost.perAttemptedCluster) },
        { label: "Per accepted cluster", value: quotientUsd(cost.perAcceptedCluster) },
        { label: "Per verified mutation", value: quotientUsd(cost.perVerifiedMutation) },
        { label: "Seconds per attempted cluster (mean, median)", value: `${quotientNumber(report.seconds.mean)}, ${quotientNumber(report.seconds.median)}` },
        ...(models.length === 0 ? [] : [{ label: "Configured models", value: models.join("; ") }]),
      ],
    },
    paragraph("The Writer's amount is Tirion's local estimate and the other agents' amounts are what the provider reported; they are shown separately and are not a common measure. Undefined means the divisor is zero."),
  ];
  const agents = agentRows(ctx);
  blocks.push(agents.length === 0 ? paragraph("No model call is recorded.") : table("Cost by agent", ["Agent", "Calls", "Known cost", "Unknown-cost calls", "Charged", "Basis"], agents));
  const clusters = ctx.data.items.filter((i) => i.disposition !== "already_killed").map((i) => clusterCostRow(ctx, i));
  if (clusters.length > 0) blocks.push(table("Cost by cluster", ["Cluster", "Disposition", "Writer (local estimate)", "Triager and Auditor (provider)", "Charged", "Time"], clusters));
  return { id: "the-ledger", title: "The ledger", blocks };
}

// ---------------------------------------------------------------------------------------------
// Agent timeline
// ---------------------------------------------------------------------------------------------

function stageText(t: ItemTimeline): string {
  if (t.stages.length === 0) return "none recorded";
  return t.stages
    .map((s) => {
      const attempt = s.attempt > 1 ? ` (attempt ${s.attempt})` : "";
      return `${s.step}${attempt} ${s.seconds === null ? "not completed" : duration(s.seconds)}`;
    })
    .join("; ");
}

function handoffText(t: ItemTimeline): string {
  return t.handoffs.length === 0 ? "none" : t.handoffs.map((h) => `${h.from} → ${h.to}`).join("; ");
}

const MAX_TIMELINE_ROWS = 200;

/** Per item: when it ran, the duration of each stage and the handoffs between agents, from run.jsonl. */
export function timelineSection(ctx: BuildContext): Section | null {
  const timelines = ctx.data.runLog.timelines;
  if (timelines.length === 0) return null;
  const baselineId = workItemId(ctx.data.report.campaign, BASELINE_ITEM_KEY);
  const rows = timelines.slice(0, MAX_TIMELINE_ROWS).map((t): Cell[] => [
    t.itemId === baselineId ? "baseline phase" : ctx.lookup.itemLabel(t.itemId),
    stamp(t.startedAt),
    stageText(t),
    handoffText(t),
  ]);
  const hidden = timelines.length - rows.length;
  const blocks: Block[] = [table("Agent timeline per item", ["Item", "First record", "Stages (duration)", "Handoffs"], rows)];
  if (hidden > 0) blocks.push(paragraph(`${plural(hidden, "more item")} are in run.jsonl.`));
  return { id: "agent-timeline", title: "Agent timeline", blocks };
}

// ---------------------------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------------------------

function externalText(cert: StateCertificate): string {
  const e = cert.file.external;
  if (e.state === "unavailable") return "unavailable";
  const matches = e.head === cert.file.body.target.finalCandidateCommit ? "matches the final commit" : "DOES NOT match the final commit";
  return `SonarQube ${e.status}, ${matches}`;
}

function statusLabel(s: CertificateStatus): string {
  if (s.state !== "superseded") return s.state;
  return s.supersededBy === null ? "superseded" : `superseded by ${s.supersededBy.slice(0, 12)}`;
}

function certificateRow(ctx: BuildContext, s: CertificateStatus): Cell[] {
  const c = s.cert;
  const body = c.file.body;
  return [
    ctx.lookup.clusterLabel(body.cluster.id),
    link(c.file.certificate_id.slice(0, 16), certificateHref(ctx, c)),
    statusLabel(s),
    String(body.claimed.length),
    String(body.additionalKills?.length ?? 0),
    externalText(c),
    code(verifyCommand(ctx.data.stateName, c)),
  ];
}

const CERTIFICATE_HEAD = ["Cluster", "Certificate", "Status", "Claimed kills", "Additional kills", "External", "Replay command"];

/** Current certificates (final or provisional) first, superseded ones listed apart, each found by its full id; with the replay command. */
export function certificatesSection(ctx: BuildContext): Section | null {
  const { problems } = ctx.data.certificates;
  const entries = ctx.data.certificateIndex.entries;
  if (entries.length === 0 && problems.length === 0) return null;
  const current = entries.filter((e) => e.state !== "superseded");
  const superseded = entries.filter((e) => e.state === "superseded");
  const blocks: Block[] = [];
  if (entries.length > 0) {
    blocks.push(
      paragraph(`${plural(current.length, "current certificate")} (${current.filter((e) => e.state === "final").length} final, ${current.filter((e) => e.state === "provisional").length} provisional) and ${plural(superseded.length, "superseded certificate")}. Certificates are told apart by their full id: a reissued certificate sits in its own directory next to the one it supersedes.`),
      paragraph("Replay prints three separate results: INTEGRITY (hashes and archived evidence), REPRODUCED (rebuild and rerun in the verifier; needs Docker and the verifier image) and EXTERNAL (the recorded SonarQube result). Add --integrity-only for the first alone."),
      table("Current certificates and how to replay them", CERTIFICATE_HEAD, current.map((e) => certificateRow(ctx, e))),
    );
    if (superseded.length > 0) blocks.push(table("Superseded certificates (kept, no longer current)", CERTIFICATE_HEAD, superseded.map((e) => certificateRow(ctx, e))));
  }
  if (problems.length > 0) blocks.push({ kind: "list", items: problems.map((p) => clip(p, 300)) });
  return { id: "certificates", title: "Certificates", blocks };
}

// ---------------------------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------------------------

export function notesSection(ctx: BuildContext): Section {
  const { data } = ctx;
  const blocks: Block[] = [
    paragraph("Generated from the outcomes ledger, the cost ledger, run.jsonl, crew-config.json, the certificates and, when present, the Gatekeeper summary. Nothing is estimated or taken from a previous report."),
    { kind: "list", items: data.report.definitions },
  ];
  if (data.missing.length > 0) {
    blocks.push(paragraph("Sources not found in this state:"), { kind: "list", items: data.missing });
  }
  return { id: "notes", title: "Notes and definitions", blocks };
}
