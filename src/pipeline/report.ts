/**
 * The campaign report: JSON and Markdown from the outcomes store, nothing estimated.
 *
 * Definitions (stated in the report itself):
 *  - attempted: items with a recorded disposition other than already_killed (work was done or tried);
 *  - held: held_unsupported plus uncertain;
 *  - cost per attempted cluster, per accepted cluster and per verified mutation: the campaign's total charged cost
 *    (known costs plus the full reservation of every unknown call) divided by the count;
 *  - a division by zero is reported as the text "undefined", never as 0.
 */
import type { AcceptedTest, AgentCosts, ItemRecord, MutationRecord, NonKillingRecord } from "./outcomes.js";

export type Quotient = number | "undefined";

export interface ReportInput {
  readonly campaign: string;
  readonly items: readonly ItemRecord[];
  readonly mutations: readonly MutationRecord[];
  readonly acceptedTests: readonly AcceptedTest[];
  /** New test methods that killed nothing new, by accepted item. */
  readonly nonKillingTests?: readonly NonKillingRecord[];
  readonly costsByAgent: Readonly<Record<string, AgentCosts>>;
  readonly stageTotals: Readonly<Record<string, number>>;
  readonly openClusters: number;
  readonly budget: { readonly limitUsd: number; readonly openingUsd: number; readonly spentUsd: number; readonly remainingUsd: number } | null;
}

export interface Report {
  readonly campaign: string;
  readonly definitions: readonly string[];
  readonly clusters: {
    readonly attempted: number;
    readonly accepted: number;
    readonly held: number;
    readonly rejected: number;
    /** The Triager read the evidence and found no documented contract or no distinguishable mutation. */
    readonly deferred: number;
    /** An agent itself failed (invalid output twice, provider error); reported apart from deferred. */
    readonly agentFailures: number;
    readonly suspectedBugs: number;
    readonly alreadyKilled: number;
    readonly infrastructureErrors: number;
    readonly remainingOpen: number;
  };
  readonly mutations: {
    readonly distinctKilled: number;
    readonly suspectedEquivalent: number;
    readonly unresolved: number;
    readonly open: number;
  };
  readonly testsAccepted: number;
  /** Information only: test methods that passed but are named by no newly killed mutation. */
  readonly nonKillingTests: readonly NonKillingRecord[];
  readonly seconds: { readonly mean: Quotient; readonly median: Quotient };
  readonly cost: {
    readonly totalChargedUsd: number;
    readonly totalKnownUsd: number;
    readonly unknownCostCalls: number;
    readonly perAttemptedCluster: Quotient;
    readonly perAcceptedCluster: Quotient;
    readonly perVerifiedMutation: Quotient;
    readonly perAgent: Readonly<Record<string, AgentCosts>>;
    /** The Writer's known cost: a local estimate made by Tirion, not a provider's bill. */
    readonly writerLocalEstimateUsd: number;
    /** The Triager's and the Auditor's known cost, as the provider reported it. */
    readonly agentsProviderReportedUsd: number;
  };
  readonly stageTimeShares: Readonly<Record<string, Quotient>>;
  readonly budget: ReportInput["budget"];
}

/** `numerator / denominator`, or "undefined" when the denominator is zero. */
export function divide(numerator: number, denominator: number): Quotient {
  return denominator === 0 ? "undefined" : numerator / denominator;
}

export function mean(values: readonly number[]): Quotient {
  return divide(values.reduce((a, b) => a + b, 0), values.length);
}

export function median(values: readonly number[]): Quotient {
  if (values.length === 0) return "undefined";
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2;
}

function count(items: readonly ItemRecord[], ...dispositions: string[]): number {
  return items.filter((i) => dispositions.includes(i.disposition)).length;
}

function sumAgents(costs: ReportInput["costsByAgent"]): { charged: number; known: number; unknown: number } {
  let charged = 0;
  let known = 0;
  let unknown = 0;
  for (const bucket of Object.values(costs)) {
    charged += bucket.chargedUsd;
    known += bucket.knownUsd;
    unknown += bucket.unknownCalls;
  }
  return { charged, known, unknown };
}

/** The known cost of every agent but the Writer. */
function agentsKnownUsd(costs: ReportInput["costsByAgent"]): number {
  return Object.entries(costs)
    .filter(([agent]) => agent !== "writer")
    .reduce((total, [, bucket]) => total + bucket.knownUsd, 0);
}

export function computeReport(input: ReportInput): Report {
  const attemptedItems = input.items.filter((i) => i.disposition !== "already_killed");
  const totals = sumAgents(input.costsByAgent);
  const killed = input.mutations.filter((m) => m.state === "killed").length;
  const stageSum = Object.values(input.stageTotals).reduce((a, b) => a + b, 0);
  const shares: Record<string, Quotient> = {};
  for (const [stage, seconds] of Object.entries(input.stageTotals)) shares[stage] = divide(seconds, stageSum);
  const seconds = attemptedItems.map((i) => i.seconds);
  return {
    campaign: input.campaign,
    definitions: [
      "attempted: items with a recorded disposition other than already_killed",
      "held: held_unsupported plus uncertain",
      "deferred: the Triager read the evidence and found no documented contract or no distinguishable mutation; agent_failure: an agent itself failed (invalid output twice, provider error) and is counted apart",
      "Writer cost is a local estimate made by Tirion; Triager and Auditor cost is reported by the provider; the two amounts are shown separately and are not a common measure",
      "cost per attempted cluster, per accepted cluster and per verified mutation: total charged cost of the campaign (known costs plus the full reservation of each unknown call) divided by the count",
      "undefined: the divisor is zero",
    ],
    clusters: {
      attempted: attemptedItems.length,
      accepted: count(input.items, "accepted"),
      held: count(input.items, "held_unsupported", "uncertain"),
      rejected: count(input.items, "rejected"),
      deferred: count(input.items, "deferred"),
      agentFailures: count(input.items, "agent_failure"),
      suspectedBugs: count(input.items, "suspected_bug"),
      alreadyKilled: count(input.items, "already_killed"),
      infrastructureErrors: count(input.items, "infrastructure_error"),
      remainingOpen: input.openClusters,
    },
    mutations: {
      distinctKilled: killed,
      suspectedEquivalent: input.mutations.filter((m) => m.state === "suspected_equivalent").length,
      unresolved: input.mutations.filter((m) => m.state === "unresolved").length,
      open: input.mutations.filter((m) => m.state === "open").length,
    },
    testsAccepted: input.acceptedTests.length,
    nonKillingTests: (input.nonKillingTests ?? []).map((r) => ({ itemId: r.itemId, tests: [...r.tests] })),
    seconds: { mean: mean(seconds), median: median(seconds) },
    cost: {
      totalChargedUsd: totals.charged,
      totalKnownUsd: totals.known,
      unknownCostCalls: totals.unknown,
      perAttemptedCluster: divide(totals.charged, attemptedItems.length),
      perAcceptedCluster: divide(totals.charged, count(input.items, "accepted")),
      perVerifiedMutation: divide(totals.charged, killed),
      perAgent: input.costsByAgent,
      writerLocalEstimateUsd: input.costsByAgent["writer"]?.knownUsd ?? 0,
      agentsProviderReportedUsd: agentsKnownUsd(input.costsByAgent),
    },
    stageTimeShares: shares,
    budget: input.budget,
  };
}

function fmt(value: Quotient, digits = 4, prefix = ""): string {
  return value === "undefined" ? "undefined" : `${prefix}${value.toFixed(digits)}`;
}

function percent(share: Quotient): string {
  return share === "undefined" ? "undefined" : `${(share * 100).toFixed(1)} %`;
}

export function renderMarkdown(report: Report): string {
  const c = report.clusters;
  const lines = [
    `# Graveyard Shift report: ${report.campaign}`,
    "",
    "## Clusters",
    "",
    `- attempted: ${c.attempted}`,
    `- accepted: ${c.accepted}`,
    `- held (unsupported or uncertain): ${c.held}`,
    `- rejected: ${c.rejected}`,
    `- deferred (no documented contract or no distinguishable mutation): ${c.deferred}`,
    `- agent failures (an agent failed; not a finding about the cluster): ${c.agentFailures}`,
    `- suspected bugs: ${c.suspectedBugs}`,
    `- already killed (skipped): ${c.alreadyKilled}`,
    `- infrastructure errors (not rejections): ${c.infrastructureErrors}`,
    `- remaining open clusters: ${c.remainingOpen}`,
    "",
    "## Mutations",
    "",
    `- distinct mutations killed: ${report.mutations.distinctKilled}`,
    `- suspected equivalent (opinion of the Triager): ${report.mutations.suspectedEquivalent}`,
    `- unresolved: ${report.mutations.unresolved}`,
    `- open: ${report.mutations.open}`,
    `- tests accepted: ${report.testsAccepted}`,
    `- new test methods that killed nothing new (information, not a rejection): ${report.nonKillingTests.reduce((n, r) => n + r.tests.length, 0)}`,
    ...report.nonKillingTests.map((r) => `  - ${r.itemId}: ${r.tests.join(", ")}`),
    "",
    "## Time",
    "",
    `- mean seconds per attempted cluster: ${fmt(report.seconds.mean, 1)}`,
    `- median seconds per attempted cluster: ${fmt(report.seconds.median, 1)}`,
    ...Object.entries(report.stageTimeShares).map(([stage, share]) => `- stage ${stage}: ${percent(share)}`),
    "",
    "## Cost",
    "",
    `- total charged: ${fmt(report.cost.totalChargedUsd, 4, "$")}`,
    `- total known: ${fmt(report.cost.totalKnownUsd, 4, "$")}`,
    `- Writer, local estimate by Tirion: ${fmt(report.cost.writerLocalEstimateUsd, 4, "$")}`,
    `- Triager and Auditor, provider-reported: ${fmt(report.cost.agentsProviderReportedUsd, 4, "$")}`,
    `- calls with unknown cost: ${report.cost.unknownCostCalls}`,
    `- per attempted cluster: ${fmt(report.cost.perAttemptedCluster, 4, "$")}`,
    `- per accepted cluster: ${fmt(report.cost.perAcceptedCluster, 4, "$")}`,
    `- per verified mutation: ${fmt(report.cost.perVerifiedMutation, 4, "$")}`,
    ...Object.entries(report.cost.perAgent).map(
      ([agent, b]) => `- agent ${agent}: ${b.calls} call(s), known ${fmt(b.knownUsd, 4, "$")}, ${b.unknownCalls} unknown, charged ${fmt(b.chargedUsd, 4, "$")}`,
    ),
  ];
  if (report.budget !== null) {
    lines.push("", "## Budget", "", `- limit: ${fmt(report.budget.limitUsd, 2, "$")}`, `- opening balance: ${fmt(report.budget.openingUsd, 2, "$")}`, `- spent: ${fmt(report.budget.spentUsd, 4, "$")}`, `- remaining: ${fmt(report.budget.remainingUsd, 4, "$")}`);
  }
  lines.push("", "## Definitions", "", ...report.definitions.map((d) => `- ${d}`), "");
  return lines.join("\n");
}
