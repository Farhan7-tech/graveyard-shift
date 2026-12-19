/**
 * The work plan: Scout and Clusterer, deterministic and free of any model.
 *
 * The baseline PIT report is parsed strictly, its SURVIVED and NO_COVERAGE mutations are grouped into clusters of
 * one method (at most six mutations, indexes kept), and the clusters are ordered SURVIVED before NO_COVERAGE and
 * otherwise in the clusterer's own order. The filters select clusters afterwards and never change their ids.
 */
import { MAX_CLUSTER_MUTATIONS, parseCluster, type Cluster, type MutationRef } from "../contracts.js";
import { buildWorkItems, selectCandidates, type WorkItem } from "../pit/baseline.js";
import { shortId } from "../pit/identity.js";
import { parseMutationsXml, pitReportProblem, type PitMutation } from "../pit/parse.js";
import { workItemId } from "../store/ids.js";

export interface PlanFilters {
  /** Simple class names (`ISBNValidator`, or `Outer$Inner`); a cluster matches when its class matches any of them. */
  readonly classes: readonly string[];
  readonly cluster?: string | undefined;
  readonly limit?: number | undefined;
}

export interface PlannedCluster {
  readonly cluster: Cluster;
  /** Work item key: the cluster id. */
  readonly itemKey: string;
  /** Work item id from the campaign and the cluster id. */
  readonly itemId: string;
}

export interface WorkPlan {
  /** Every cluster of the baseline, in work order. */
  readonly all: readonly PlannedCluster[];
  /** The clusters the filters selected, in work order. */
  readonly selected: readonly PlannedCluster[];
  readonly mutations: readonly PitMutation[];
  readonly partial: boolean | null;
}

export class PlanError extends Error {
  override readonly name = "PlanError";
}

function simpleNames(className: string): string[] {
  const last = className.slice(className.lastIndexOf(".") + 1);
  const outer = last.split("$")[0] ?? last;
  return [last, outer];
}

/** The reference of a baseline survivor; any other baseline status is an error. */
export function toRef(m: PitMutation): MutationRef {
  if (m.status !== "SURVIVED" && m.status !== "NO_COVERAGE") {
    throw new PlanError(`mutation ${shortId(m.key)} has status ${m.status}, which is not a candidate`);
  }
  return {
    key: m.key,
    displayId: shortId(m.key),
    className: m.mutatedClass,
    method: m.mutatedMethod,
    descriptor: m.methodDescription,
    indexes: [...m.indexes],
    mutator: m.mutator,
    line: m.lineNumber,
    description: m.description,
    baselineStatus: m.status,
  };
}

export function clusterOf(item: WorkItem): Cluster {
  const parsed = parseCluster({
    id: item.id,
    className: item.mutatedClass,
    method: item.mutatedMethod,
    descriptor: item.methodDescription,
    mutations: item.mutations.map(toRef),
  });
  if (!parsed.ok) throw new PlanError(`the clusterer built an invalid cluster: ${parsed.error}`);
  return parsed.value;
}

/** SURVIVED clusters first, then NO_COVERAGE; inside a status the clusterer's order is kept. */
export function orderClusters(items: readonly WorkItem[]): WorkItem[] {
  const survived = items.filter((i) => i.status === "SURVIVED");
  const uncovered = items.filter((i) => i.status === "NO_COVERAGE");
  return [...survived, ...uncovered];
}

export function matchesClass(cluster: Cluster, classes: readonly string[]): boolean {
  if (classes.length === 0) return true;
  const names = new Set(simpleNames(cluster.className));
  return classes.some((c) => names.has(c));
}

export function applyFilters(clusters: readonly PlannedCluster[], filters: PlanFilters): PlannedCluster[] {
  let chosen = clusters.filter((c) => matchesClass(c.cluster, filters.classes));
  if (filters.cluster !== undefined) chosen = chosen.filter((c) => c.cluster.id === filters.cluster);
  if (filters.limit !== undefined) {
    if (!Number.isInteger(filters.limit) || filters.limit < 0) throw new PlanError("--limit must be a non-negative integer");
    chosen = chosen.slice(0, filters.limit);
  }
  return chosen;
}

/** Builds the plan of a campaign from the text of a baseline `mutations.xml`. */
export function buildPlan(xml: string, campaignId: string, filters: PlanFilters): WorkPlan {
  const report = parseMutationsXml(xml);
  const problem = pitReportProblem(report);
  if (problem !== null) throw new PlanError(`the baseline is not usable: ${problem}; run the baseline again`);
  const candidates = selectCandidates(report.mutations);
  const items = orderClusters(buildWorkItems(candidates, MAX_CLUSTER_MUTATIONS));
  const all = items.map((item) => {
    const cluster = clusterOf(item);
    return { cluster, itemKey: cluster.id, itemId: workItemId(campaignId, cluster.id) };
  });
  if (new Set(all.map((c) => c.cluster.id)).size !== all.length) throw new PlanError("two clusters share an id");
  const selected = applyFilters(all, filters);
  if (filters.cluster !== undefined && selected.length === 0 && all.every((c) => c.cluster.id !== filters.cluster)) {
    throw new PlanError(`the baseline has no cluster ${filters.cluster}`);
  }
  return { all, selected, mutations: report.mutations, partial: report.partial };
}
