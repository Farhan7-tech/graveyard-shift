/** Names for clusters and items, taken from the ledger's own records. */
import type { ItemRecord, MutationRecord } from "../pipeline/outcomes.js";
import type { GazetteData, LedgerItem } from "./collect.js";
import { lastSegment } from "./format.js";

export interface Lookup {
  /** `Class#method` of a cluster when the ledger knows it, else the cluster id. */
  clusterLabel(clusterId: string): string;
  /** The cluster label of an item, else the item id. */
  itemLabel(itemId: string): string;
  itemRecord(itemId: string): ItemRecord | undefined;
  /** The simple class name, or the full name when another class of the campaign has the same simple name. */
  className(qualified: string): string;
  /** `Class#method line N, Mutator` for a mutation record, with the class named by `className`. */
  mutation(m: MutationRecord): string;
}

export function makeLookup(data: Pick<GazetteData, "items" | "mutations" | "ledgerItems">): Lookup {
  const firstOfCluster = new Map<string, MutationRecord>();
  for (const m of data.mutations) if (!firstOfCluster.has(m.clusterId)) firstOfCluster.set(m.clusterId, m);
  const records = new Map<string, ItemRecord>(data.items.map((i) => [i.itemId, i]));
  const queued = new Map<string, LedgerItem>(data.ledgerItems.map((i) => [i.id, i]));
  const qualifiedBySimple = new Map<string, Set<string>>();
  for (const name of [...data.mutations.map((m) => m.className), ...data.items.map((i) => i.className)]) {
    const simple = lastSegment(name);
    qualifiedBySimple.set(simple, (qualifiedBySimple.get(simple) ?? new Set<string>()).add(name));
  }
  const className = (qualified: string): string => ((qualifiedBySimple.get(lastSegment(qualified))?.size ?? 0) > 1 ? qualified : lastSegment(qualified));
  const clusterLabel = (clusterId: string): string => {
    const m = firstOfCluster.get(clusterId);
    return m === undefined ? clusterId : `${className(m.className)}#${m.method}`;
  };
  return {
    clusterLabel,
    className,
    mutation: (m) => `${className(m.className)}#${m.method} line ${m.line}, ${lastSegment(m.mutator)}`,
    itemLabel: (itemId) => {
      const record = records.get(itemId);
      if (record !== undefined) return clusterLabel(record.clusterId);
      const item = queued.get(itemId);
      return item === undefined ? itemId : clusterLabel(item.key);
    },
    itemRecord: (itemId) => records.get(itemId),
  };
}
