import { compareCodeUnits } from "../compare.js";
import { sha256Hex, shortId } from "./identity.js";
import { MUTATION_STATUSES, type MutationStatus, type PitMutation } from "./parse.js";

export type StatusCounts = Readonly<Record<MutationStatus, number>>;

export const MAX_WORK_ITEM_SIZE = 6;

export function countByStatus(mutations: readonly PitMutation[]): StatusCounts {
  const counts = Object.fromEntries(MUTATION_STATUSES.map((s) => [s, 0])) as Record<MutationStatus, number>;
  for (const m of mutations) {
    counts[m.status] += 1;
  }
  return counts;
}

const compareText = compareCodeUnits;

/** Sorted distinct mutator class names present in a run, exactly as PIT wrote them. */
export function mutatorsObserved(mutations: readonly PitMutation[]): string[] {
  return [...new Set(mutations.map((m) => m.mutator))].sort(compareText);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function indexByKey(mutations: readonly PitMutation[], label: string): Map<string, PitMutation> {
  const map = new Map<string, PitMutation>();
  for (const m of mutations) {
    if (map.has(m.key)) {
      throw new Error(`run ${label} holds duplicate mutation key ${shortId(m.key)}`);
    }
    map.set(m.key, m);
  }
  return map;
}

/** sha256 over the sorted `key=status` lines. Killing tests are not part of it. */
export function statusDigest(mutations: readonly PitMutation[]): string {
  const lines = mutations.map((m) => `${m.key}=${m.status}`).sort(compareText);
  return sha256Hex(lines.join("\n"));
}

export interface StatusDifference {
  readonly key: string;
  readonly a: MutationStatus;
  readonly b: MutationStatus;
}

export interface KillingTestDifference {
  readonly key: string;
  readonly onlyInA: readonly string[];
  readonly onlyInB: readonly string[];
}

export interface RunComparison {
  readonly keySetsEqual: boolean;
  /** Keys present in run A and absent from run B. */
  readonly missingKeys: readonly string[];
  /** Keys present in run B and absent from run A. */
  readonly extraKeys: readonly string[];
  /** Keys in both runs whose status differs. */
  readonly statusDifferences: readonly StatusDifference[];
  /** Keys in both runs whose killing-test set differs. Informational: it does not affect `stable`. */
  readonly killingTestDifferences: readonly KillingTestDifference[];
  /** The two runs hold the same set of mutator class names. */
  readonly mutatorSetsEqual: boolean;
  /** Same keys, no status differences and the same mutators. */
  readonly stable: boolean;
  readonly digestA: string;
  readonly digestB: string;
  readonly countsA: StatusCounts;
  readonly countsB: StatusCounts;
}

function setDifference(a: readonly string[], b: readonly string[]): string[] {
  const other = new Set(b);
  return [...new Set(a)].filter((x) => !other.has(x)).sort(compareText);
}

export function compareRuns(a: readonly PitMutation[], b: readonly PitMutation[]): RunComparison {
  const mapA = indexByKey(a, "A");
  const mapB = indexByKey(b, "B");
  const missingKeys = [...mapA.keys()].filter((k) => !mapB.has(k)).sort(compareText);
  const extraKeys = [...mapB.keys()].filter((k) => !mapA.has(k)).sort(compareText);
  const statusDifferences: StatusDifference[] = [];
  const killingTestDifferences: KillingTestDifference[] = [];
  for (const key of [...mapA.keys()].sort(compareText)) {
    const ma = mapA.get(key);
    const mb = mapB.get(key);
    if (ma === undefined || mb === undefined) {
      continue;
    }
    if (ma.status !== mb.status) {
      statusDifferences.push({ key, a: ma.status, b: mb.status });
    }
    const onlyInA = setDifference(ma.killingTests, mb.killingTests);
    const onlyInB = setDifference(mb.killingTests, ma.killingTests);
    if (onlyInA.length > 0 || onlyInB.length > 0) {
      killingTestDifferences.push({ key, onlyInA, onlyInB });
    }
  }
  const keySetsEqual = missingKeys.length === 0 && extraKeys.length === 0;
  const mutatorSetsEqual = sameList(mutatorsObserved(a), mutatorsObserved(b));
  return {
    keySetsEqual,
    missingKeys,
    extraKeys,
    statusDifferences,
    killingTestDifferences,
    mutatorSetsEqual,
    stable: keySetsEqual && statusDifferences.length === 0 && mutatorSetsEqual,
    digestA: statusDigest(a),
    digestB: statusDigest(b),
    countsA: countByStatus(a),
    countsB: countByStatus(b),
  };
}

export interface Candidates {
  readonly survived: readonly PitMutation[];
  readonly noCoverage: readonly PitMutation[];
}

/** SURVIVED and NO_COVERAGE only, kept apart. TIMED_OUT and every error status are never candidates. */
export function selectCandidates(mutations: readonly PitMutation[]): Candidates {
  return {
    survived: mutations.filter((m) => m.status === "SURVIVED"),
    noCoverage: mutations.filter((m) => m.status === "NO_COVERAGE"),
  };
}

/** Simple class name of the mutator without its package and without a `_VARIANT` suffix. */
export function mutatorFamily(mutator: string): string {
  const simple = mutator.slice(mutator.lastIndexOf(".") + 1);
  const underscore = simple.indexOf("_");
  return underscore > 0 ? simple.slice(0, underscore) : simple;
}

/** 0 boundary, 1 conditional, 2 everything else. Lower goes first. */
export function familyRank(family: string): number {
  if (/boundary/i.test(family)) {
    return 0;
  }
  if (/conditional/i.test(family)) {
    return 1;
  }
  return 2;
}

export interface WorkItem {
  readonly id: string;
  readonly mutatedClass: string;
  readonly mutatedMethod: string;
  readonly methodDescription: string;
  readonly status: "SURVIVED" | "NO_COVERAGE";
  /** Rank of the item's first mutation: 0 boundary, 1 conditional, 2 other. */
  readonly rank: number;
  readonly mutations: readonly PitMutation[];
}

function compareIndexes(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return a.length - b.length;
}

function compareMutationsInGroup(a: PitMutation, b: PitMutation): number {
  const fa = mutatorFamily(a.mutator);
  const fb = mutatorFamily(b.mutator);
  return (
    familyRank(fa) - familyRank(fb) ||
    compareText(fa, fb) ||
    a.lineNumber - b.lineNumber ||
    compareIndexes(a.indexes, b.indexes) ||
    compareText(a.key, b.key)
  );
}

const STATUS_ORDER = { SURVIVED: 0, NO_COVERAGE: 1 } as const;

/** Groups mutations by class, method and descriptor; every mutation must have the status it was listed under. */
function groupByMethod(list: readonly PitMutation[], status: WorkItem["status"]): Map<string, PitMutation[]> {
  const groups = new Map<string, PitMutation[]>();
  for (const m of list) {
    if (m.status !== status) {
      throw new Error(`mutation ${shortId(m.key)} has status ${m.status} but was listed as ${status}`);
    }
    const groupKey = JSON.stringify([m.mutatedClass, m.mutatedMethod, m.methodDescription]);
    const group = groups.get(groupKey);
    if (group === undefined) {
      groups.set(groupKey, [m]);
    } else {
      group.push(m);
    }
  }
  return groups;
}

/** One work item for a non-empty, already ordered chunk of a group. */
function workItemFor(chunk: readonly PitMutation[], status: WorkItem["status"]): WorkItem | undefined {
  const first = chunk[0];
  if (first === undefined) {
    return undefined;
  }
  return {
    id: `wi-${sha256Hex(chunk.map((m) => m.key).join("\n")).slice(0, 10)}`,
    mutatedClass: first.mutatedClass,
    mutatedMethod: first.mutatedMethod,
    methodDescription: first.methodDescription,
    status,
    rank: familyRank(mutatorFamily(first.mutator)),
    mutations: chunk,
  };
}

/**
 * Group by status, then class + method + descriptor, then order by mutator family (boundary, conditional,
 * the rest) and cut into work items of at most `maxSize`. Same-family mutations stay adjacent.
 * Statuses are never mixed in one item so SURVIVED and NO_COVERAGE stay separate.
 * The output order depends only on the mutation data.
 */
export function buildWorkItems(candidates: Candidates, maxSize: number = MAX_WORK_ITEM_SIZE): WorkItem[] {
  if (!Number.isInteger(maxSize) || maxSize < 1) {
    throw new RangeError(`maxSize must be a positive integer, got ${maxSize}`);
  }
  const items: WorkItem[] = [];
  const chunkIndex = new Map<WorkItem, number>();
  const parts: ReadonlyArray<readonly [WorkItem["status"], readonly PitMutation[]]> = [
    ["SURVIVED", candidates.survived],
    ["NO_COVERAGE", candidates.noCoverage],
  ];
  for (const [status, list] of parts) {
    for (const group of groupByMethod(list, status).values()) {
      const sorted = [...group].sort(compareMutationsInGroup);
      for (let start = 0; start < sorted.length; start += maxSize) {
        const item = workItemFor(sorted.slice(start, start + maxSize), status);
        if (item !== undefined) {
          chunkIndex.set(item, start / maxSize);
          items.push(item);
        }
      }
    }
  }
  return items.sort(
    (a, b) =>
      a.rank - b.rank ||
      compareText(a.mutatedClass, b.mutatedClass) ||
      compareText(a.mutatedMethod, b.mutatedMethod) ||
      compareText(a.methodDescription, b.methodDescription) ||
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      (chunkIndex.get(a) ?? 0) - (chunkIndex.get(b) ?? 0),
  );
}
