import { compareCodeUnits } from "../compare.js";
import {
  buildWorkItems,
  compareRuns,
  countByStatus,
  mutatorFamily,
  mutatorsObserved,
  selectCandidates,
  statusDigest,
  type RunComparison,
  type StatusCounts,
} from "./baseline.js";
import { shortId } from "./identity.js";
import type { SurefireTotals } from "./maven.js";
import type { PitMutation, PitReport } from "./parse.js";
import type { TargetConfig } from "./target.js";

export const BASELINE_SCHEMA = "gs.pit-baseline.v1";

export interface RunInput {
  readonly run: number;
  readonly durationMs: number;
  readonly reportSha256: string;
  readonly report: PitReport;
}

export interface BaselineEvidenceInput {
  readonly generatedAt: string;
  readonly config: TargetConfig;
  readonly tools: {
    readonly java: readonly string[];
    readonly maven: readonly string[];
    readonly node: string;
    /** Version of junit-platform-launcher put on the PIT class path, or null when the project already had one. */
    readonly junitPlatformLauncher: string | null;
  };
  readonly target: {
    readonly headCommit: string;
    readonly treeCleanBefore: boolean;
    readonly treeCleanAfter: boolean;
  };
  readonly mavenTest: {
    readonly durationMs: number;
    readonly surefire: SurefireTotals;
  };
  readonly runs: readonly RunInput[];
}

export interface CandidateMutationEvidence {
  readonly id: string;
  readonly key: string;
  readonly line: number;
  readonly mutator: string;
  readonly family: string;
  readonly status: string;
  readonly description: string;
}

function comparisonEvidence(base: RunInput, other: RunInput, c: RunComparison) {
  return {
    baselineRun: base.run,
    otherRun: other.run,
    stable: c.stable,
    keySetsEqual: c.keySetsEqual,
    mutatorSetsEqual: c.mutatorSetsEqual,
    digestsEqual: c.digestA === c.digestB,
    missingKeys: c.missingKeys,
    extraKeys: c.extraKeys,
    statusDifferences: c.statusDifferences,
    killingTestDifferences: c.killingTestDifferences,
  };
}

function perClassCounts(mutations: readonly PitMutation[]): Record<string, StatusCounts> {
  const byClass = new Map<string, PitMutation[]>();
  for (const m of mutations) {
    const list = byClass.get(m.mutatedClass);
    if (list === undefined) {
      byClass.set(m.mutatedClass, [m]);
    } else {
      list.push(m);
    }
  }
  const out: Record<string, StatusCounts> = {};
  for (const name of [...byClass.keys()].sort(compareCodeUnits)) {
    const list = byClass.get(name) ?? [];
    out[name] = countByStatus(list);
  }
  return out;
}

function candidateEvidence(m: PitMutation): CandidateMutationEvidence {
  return {
    id: shortId(m.key),
    key: m.key,
    line: m.lineNumber,
    mutator: m.mutator,
    family: mutatorFamily(m.mutator),
    status: m.status,
    description: m.description,
  };
}

/** Whether the evidence says the baseline is usable: at least two runs, all stable, and the tree untouched. */
export function baselineAccepted(evidence: {
  readonly stable: boolean;
  readonly target: { readonly treeCleanBefore: boolean; readonly treeCleanAfter: boolean };
}): boolean {
  return evidence.stable && evidence.target.treeCleanBefore && evidence.target.treeCleanAfter;
}

/** Assemble the evidence record from real reports. Every number is derived from the parsed runs. */
export function buildBaselineEvidence(input: BaselineEvidenceInput) {
  const [first, ...rest] = input.runs;
  if (first === undefined || rest.length === 0) {
    throw new Error("a baseline needs at least two runs to show stability");
  }
  const comparisons = rest.map((other) =>
    comparisonEvidence(first, other, compareRuns(first.report.mutations, other.report.mutations)),
  );
  const stable = comparisons.every((c) => c.stable);
  const candidates = selectCandidates(first.report.mutations);
  const workItems = buildWorkItems(candidates);

  return {
    schema: BASELINE_SCHEMA,
    generatedAt: input.generatedAt,
    stable,
    target: {
      repository: input.config.repository,
      upstream: input.config.upstream,
      baseCommit: input.config.baseCommit,
      headCommit: input.target.headCommit,
      treeCleanBefore: input.target.treeCleanBefore,
      treeCleanAfter: input.target.treeCleanAfter,
    },
    tools: {
      pit: input.config.pitVersion,
      pitJunit5Plugin: input.config.pitJunit5PluginVersion,
      commonsText: input.config.commonsTextVersion,
      commonsLang3: input.config.commonsLang3Version,
      java: input.tools.java,
      maven: input.tools.maven,
      node: input.tools.node,
      junitPlatformLauncher: input.tools.junitPlatformLauncher,
    },
    settings: {
      targetClasses: input.config.targetClasses,
      targetTests: input.config.targetTests,
      mutators: input.config.mutators,
      threads: input.config.threads,
      fullMutationMatrix: input.config.fullMutationMatrix,
      outputFormat: "XML",
      timestampedReports: false,
      runs: input.runs.length,
    },
    mavenTest: {
      durationMs: input.mavenTest.durationMs,
      surefire: input.mavenTest.surefire,
    },
    runs: input.runs.map((r) => ({
      run: r.run,
      durationMs: r.durationMs,
      reportSha256: r.reportSha256,
      partial: r.report.partial,
      unknownFields: r.report.unknownFields,
      mutationCount: r.report.mutations.length,
      mutatorsObserved: mutatorsObserved(r.report.mutations),
      counts: countByStatus(r.report.mutations),
      digest: statusDigest(r.report.mutations),
    })),
    comparisons,
    perClass: perClassCounts(first.report.mutations),
    candidates: {
      statuses: ["SURVIVED", "NO_COVERAGE"],
      survivedCount: candidates.survived.length,
      noCoverageCount: candidates.noCoverage.length,
      workItemCount: workItems.length,
      groups: workItems.map((item) => ({
        id: item.id,
        class: item.mutatedClass,
        method: item.mutatedMethod,
        descriptor: item.methodDescription,
        status: item.status,
        mutations: item.mutations.map(candidateEvidence),
      })),
    },
  };
}

/** Strings from `forbidden` found in the text. Used to keep absolute local paths out of evidence. */
export function findForbiddenStrings(text: string, forbidden: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const value of forbidden) {
    if (value.length < 3) {
      continue;
    }
    variants.add(value);
    variants.add(value.replaceAll("\\", "/"));
    variants.add(JSON.stringify(value).slice(1, -1));
  }
  return [...variants].filter((v) => text.includes(v));
}
