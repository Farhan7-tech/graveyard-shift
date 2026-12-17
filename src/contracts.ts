/**
 * Shared handoff contracts for the crew: plain data types plus small, strict runtime validators.
 * No other behavior lives here. Money, mutation identity, briefs, candidates, verdicts and audits
 * all cross process and model boundaries as JSON, so anything a model produces is parsed from
 * `unknown` and rejected on any extra or missing field, wrong enum value or broken invariant.
 */
import { isRecord } from "./json.js";

// ---------------------------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------------------------

export const AGENTS = ["triager", "writer", "auditor"] as const;
export type Agent = (typeof AGENTS)[number];

export const PROVIDERS = ["tirion", "claude-cli", "anthropic-api"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const COST_SOURCES = ["provider_reported", "local_estimate", "unknown"] as const;
export type CostSource = (typeof COST_SOURCES)[number];

export const CALL_OUTCOMES = ["ok", "error", "timeout", "invalid_output"] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export const BASELINE_STATUSES = ["SURVIVED", "NO_COVERAGE"] as const;
export type BaselineStatus = (typeof BASELINE_STATUSES)[number];

export const SOURCE_KINDS = [
  "javadoc",
  "specification",
  "established-test",
  "source-comment",
  "implementation",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const BRIEF_DECISIONS = ["write", "defer"] as const;
export type BriefDecision = (typeof BRIEF_DECISIONS)[number];

export const ASSESSMENTS = ["distinguishable", "likely_equivalent", "uncertain"] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

export const VERIFY_STAGES = ["policy", "original", "suite", "pit", "complete"] as const;
export type VerifyStage = (typeof VERIFY_STAGES)[number];

export const DISPOSITIONS = ["SUPPORTED", "UNSUPPORTED", "CONTRADICTS", "UNCERTAIN"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

// ---------------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------------

/** One paid (or free) model call. Unknown cost is `null` with source "unknown", never 0. */
export interface CostRecord {
  readonly callId: string;
  readonly agent: Agent;
  readonly item: string;
  readonly provider: Provider;
  readonly configuredModel: string;
  readonly servedModels: readonly string[];
  readonly sessionId: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly costUsd: number | null;
  readonly costSource: CostSource;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly outcome: CallOutcome;
}

// ---------------------------------------------------------------------------------------------
// Mutations and clusters
// ---------------------------------------------------------------------------------------------

export interface MutationRef {
  readonly key: string;
  readonly displayId: string;
  readonly className: string;
  readonly method: string;
  readonly descriptor: string;
  readonly indexes: readonly number[];
  readonly mutator: string;
  readonly line: number;
  readonly description: string;
  readonly baselineStatus: BaselineStatus;
}

/** Related mutations of one method, 1 to 6 per work item. */
export interface Cluster {
  readonly id: string;
  readonly className: string;
  readonly method: string;
  readonly descriptor: string;
  readonly mutations: readonly MutationRef[];
}

// ---------------------------------------------------------------------------------------------
// Evidence and briefs
// ---------------------------------------------------------------------------------------------

export interface SourceDoc {
  readonly id: string;
  readonly kind: SourceKind;
  readonly title: string;
  /** URL or repository path. */
  readonly location: string;
  /** Commit or page revision. */
  readonly revision: string;
  readonly sha256: string;
  readonly text: string;
}

export interface Quote {
  readonly sourceId: string;
  readonly quote: string;
  readonly location: string;
}

export interface MutationAssessment {
  readonly key: string;
  readonly assessment: Assessment;
  readonly reason: string;
}

export interface SuggestedCase {
  readonly input: string;
  readonly expected: string;
  readonly rationale: string;
}

export interface TestBrief {
  readonly clusterId: string;
  readonly decision: BriefDecision;
  readonly deferReason: string | null;
  readonly behaviorAtRisk: string;
  readonly contract: readonly Quote[];
  readonly mutationAssessments: readonly MutationAssessment[];
  readonly suggestedCases: readonly SuggestedCase[];
}

// ---------------------------------------------------------------------------------------------
// Candidate and verification
// ---------------------------------------------------------------------------------------------

export interface Candidate {
  readonly clusterId: string;
  readonly className: string;
  readonly testPath: string;
  readonly testClassName: string;
  readonly content: string;
  readonly contentSha256: string;
  readonly baseCommit: string;
  readonly previousContent: string | null;
  /** 1 to 3. */
  readonly round: number;
  readonly tirionSessionId: string;
}

export interface PolicyFinding {
  readonly rule: string;
  readonly message: string;
  readonly line: number | null;
}

export interface TestRun {
  readonly index: number;
  readonly testsRun: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly testNames: readonly string[];
  readonly durationMs: number;
}

export interface MutationOutcome {
  readonly key: string;
  readonly before: string;
  readonly after: string;
  readonly killingTests: readonly string[];
  readonly killedByNewTest: boolean;
}

export interface SuiteResult {
  readonly testsRun: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly checks: readonly string[];
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface ArtifactRef {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
}

/** Machine verdict. `passed` requires at least one cluster mutation newly killed by the new test. */
export interface VerifyVerdict {
  readonly passed: boolean;
  readonly stage: VerifyStage;
  readonly reasons: readonly string[];
  readonly policyFindings: readonly PolicyFinding[];
  readonly runs: readonly TestRun[];
  readonly suite: SuiteResult | null;
  readonly mutations: readonly MutationOutcome[];
  readonly newlyKilled: readonly string[];
  readonly imageDigest: string;
  readonly productionTreeHash: string;
  readonly artifacts: readonly ArtifactRef[];
}

// ---------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------

export interface AuditQuote extends Quote {
  /** True when the quote text was found in the pinned source. Proves existence only. */
  readonly verified: boolean;
  readonly sourceKind: SourceKind;
}

export interface AssertionAudit {
  readonly assertionId: string;
  readonly line: number;
  readonly code: string;
  readonly expected: string;
  readonly quotes: readonly AuditQuote[];
  readonly explanation: string;
  readonly disposition: Disposition;
  /**
   * Facts the expected result depends on that no provided source states (empty when none). A SUPPORTED assertion
   * never has any; audits written before this field existed read as empty.
   */
  readonly unsourcedFacts: readonly string[];
}

export interface AuditVerdict {
  readonly candidateSha256: string;
  readonly model: string;
  readonly assertions: readonly AssertionAudit[];
  readonly overall: Disposition;
  readonly failClosedReason: string | null;
  readonly label: "llm-judgement";
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** CONTRADICTS if any, else UNSUPPORTED if any, else UNCERTAIN if any or if empty, else SUPPORTED. */
export function overallDisposition(assertions: readonly { readonly disposition: Disposition }[]): Disposition {
  if (assertions.some((a) => a.disposition === "CONTRADICTS")) return "CONTRADICTS";
  if (assertions.some((a) => a.disposition === "UNSUPPORTED")) return "UNSUPPORTED";
  if (assertions.length === 0 || assertions.some((a) => a.disposition === "UNCERTAIN")) return "UNCERTAIN";
  return "SUPPORTED";
}

export const MIN_CLUSTER_MUTATIONS = 1;
export const MAX_CLUSTER_MUTATIONS = 6;

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** Thrown internally by the field readers and turned into a `ParseResult` failure. */
class ContractError extends Error {}

function fail(path: string, message: string): never {
  throw new ContractError(`${path}: ${message}`);
}

function readObject(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) return fail(path, "expected an object");
  const actual = Object.keys(value);
  const missing = keys.filter((k) => !Object.hasOwn(value, k));
  if (missing.length > 0) fail(path, `missing field(s) ${missing.join(", ")}`);
  const extra = actual.filter((k) => !keys.includes(k));
  if (extra.length > 0) fail(path, `unexpected field(s) ${extra.join(", ")}`);
  return value;
}

function readString(value: unknown, path: string, nonEmpty = false): string {
  if (typeof value !== "string") return fail(path, "expected a string");
  if (nonEmpty && value.trim() === "") return fail(path, "must not be empty");
  return value;
}

function readNullableString(value: unknown, path: string): string | null {
  return value === null ? null : readString(value, path, true);
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") return fail(path, "expected a boolean");
  return value;
}

function readInt(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return fail(path, "expected an integer");
  if (value < min || value > max) return fail(path, `must be between ${min} and ${max}`);
  return value;
}

function readEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    return fail(path, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function readArray<T>(value: unknown, path: string, item: (v: unknown, p: string) => T): T[] {
  if (!Array.isArray(value)) return fail(path, "expected an array");
  return value.map((v, i) => item(v, `${path}[${i}]`));
}

function readSha256(value: unknown, path: string): string {
  const s = readString(value, path);
  if (!/^[0-9a-f]{64}$/.test(s)) return fail(path, "expected 64 lowercase hex characters");
  return s;
}

function guard<T>(read: () => T): ParseResult<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    if (error instanceof ContractError) return { ok: false, error: error.message };
    throw error;
  }
}

function assertUnique(values: readonly string[], path: string, what: string): void {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) fail(path, `duplicate ${what} ${JSON.stringify(v)}`);
    seen.add(v);
  }
}

// ---------------------------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------------------------

const MUTATION_KEYS = [
  "key",
  "displayId",
  "className",
  "method",
  "descriptor",
  "indexes",
  "mutator",
  "line",
  "description",
  "baselineStatus",
] as const;

function readMutationRef(value: unknown, path: string): MutationRef {
  const o = readObject(value, path, MUTATION_KEYS);
  return {
    key: readString(o["key"], `${path}.key`, true),
    displayId: readString(o["displayId"], `${path}.displayId`, true),
    className: readString(o["className"], `${path}.className`, true),
    method: readString(o["method"], `${path}.method`, true),
    descriptor: readString(o["descriptor"], `${path}.descriptor`, true),
    indexes: readArray(o["indexes"], `${path}.indexes`, (v, p) => readInt(v, p)),
    mutator: readString(o["mutator"], `${path}.mutator`, true),
    line: readInt(o["line"], `${path}.line`),
    description: readString(o["description"], `${path}.description`),
    baselineStatus: readEnum(o["baselineStatus"], `${path}.baselineStatus`, BASELINE_STATUSES),
  };
}

function readCluster(value: unknown, path: string): Cluster {
  const o = readObject(value, path, ["id", "className", "method", "descriptor", "mutations"]);
  const cluster: Cluster = {
    id: readString(o["id"], `${path}.id`, true),
    className: readString(o["className"], `${path}.className`, true),
    method: readString(o["method"], `${path}.method`, true),
    descriptor: readString(o["descriptor"], `${path}.descriptor`, true),
    mutations: readArray(o["mutations"], `${path}.mutations`, readMutationRef),
  };
  const count = cluster.mutations.length;
  if (count < MIN_CLUSTER_MUTATIONS || count > MAX_CLUSTER_MUTATIONS) {
    fail(`${path}.mutations`, `expected ${MIN_CLUSTER_MUTATIONS} to ${MAX_CLUSTER_MUTATIONS} mutations, got ${count}`);
  }
  assertUnique(
    cluster.mutations.map((m) => m.key),
    `${path}.mutations`,
    "mutation key",
  );
  cluster.mutations.forEach((m, i) => {
    if (m.className !== cluster.className || m.method !== cluster.method || m.descriptor !== cluster.descriptor) {
      fail(`${path}.mutations[${i}]`, "class, method and descriptor must match the cluster");
    }
  });
  return cluster;
}

function readQuote(value: unknown, path: string): Quote {
  const o = readObject(value, path, ["sourceId", "quote", "location"]);
  return {
    sourceId: readString(o["sourceId"], `${path}.sourceId`, true),
    quote: readString(o["quote"], `${path}.quote`, true),
    location: readString(o["location"], `${path}.location`, true),
  };
}

function readTestBrief(value: unknown, cluster: Cluster, path: string): TestBrief {
  const o = readObject(value, path, [
    "clusterId",
    "decision",
    "deferReason",
    "behaviorAtRisk",
    "contract",
    "mutationAssessments",
    "suggestedCases",
  ]);
  const clusterId = readString(o["clusterId"], `${path}.clusterId`, true);
  if (clusterId !== cluster.id) fail(`${path}.clusterId`, `expected ${JSON.stringify(cluster.id)}`);
  const decision = readEnum(o["decision"], `${path}.decision`, BRIEF_DECISIONS);
  const deferReason = readNullableString(o["deferReason"], `${path}.deferReason`);
  if (decision === "defer" && deferReason === null) fail(`${path}.deferReason`, "required when decision is defer");
  if (decision === "write" && deferReason !== null) fail(`${path}.deferReason`, "must be null when decision is write");

  const mutationAssessments = readArray(o["mutationAssessments"], `${path}.mutationAssessments`, (v, p) => {
    const a = readObject(v, p, ["key", "assessment", "reason"]);
    return {
      key: readString(a["key"], `${p}.key`, true),
      assessment: readEnum(a["assessment"], `${p}.assessment`, ASSESSMENTS),
      reason: readString(a["reason"], `${p}.reason`, true),
    };
  });
  assertUnique(
    mutationAssessments.map((a) => a.key),
    `${path}.mutationAssessments`,
    "assessment key",
  );
  const expectedKeys = new Set(cluster.mutations.map((m) => m.key));
  for (const a of mutationAssessments) {
    if (!expectedKeys.has(a.key)) fail(`${path}.mutationAssessments`, `key ${JSON.stringify(a.key)} is not in the cluster`);
  }
  const assessed = new Set(mutationAssessments.map((a) => a.key));
  const uncovered = [...expectedKeys].filter((k) => !assessed.has(k));
  if (uncovered.length > 0) {
    fail(`${path}.mutationAssessments`, `no assessment for ${uncovered.map((k) => JSON.stringify(k)).join(", ")}`);
  }

  return {
    clusterId,
    decision,
    deferReason,
    behaviorAtRisk: readString(o["behaviorAtRisk"], `${path}.behaviorAtRisk`, true),
    contract: readArray(o["contract"], `${path}.contract`, readQuote),
    mutationAssessments,
    suggestedCases: readArray(o["suggestedCases"], `${path}.suggestedCases`, (v, p) => {
      const c = readObject(v, p, ["input", "expected", "rationale"]);
      return {
        input: readString(c["input"], `${p}.input`),
        expected: readString(c["expected"], `${p}.expected`),
        rationale: readString(c["rationale"], `${p}.rationale`),
      };
    }),
  };
}

function readAuditQuote(value: unknown, path: string): AuditQuote {
  const o = readObject(value, path, ["sourceId", "quote", "location", "verified", "sourceKind"]);
  return {
    sourceId: readString(o["sourceId"], `${path}.sourceId`, true),
    quote: readString(o["quote"], `${path}.quote`, true),
    location: readString(o["location"], `${path}.location`, true),
    verified: readBoolean(o["verified"], `${path}.verified`),
    sourceKind: readEnum(o["sourceKind"], `${path}.sourceKind`, SOURCE_KINDS),
  };
}

const ASSERTION_AUDIT_KEYS = ["assertionId", "line", "code", "expected", "quotes", "explanation", "disposition"] as const;

function readAssertionAudit(value: unknown, path: string): AssertionAudit {
  // `unsourcedFacts` is optional on input so that audits archived before the field existed still read.
  const withFacts = isRecord(value) && Object.hasOwn(value, "unsourcedFacts");
  const o = readObject(value, path, withFacts ? [...ASSERTION_AUDIT_KEYS, "unsourcedFacts"] : ASSERTION_AUDIT_KEYS);
  const disposition = readEnum(o["disposition"], `${path}.disposition`, DISPOSITIONS);
  const unsourcedFacts = withFacts ? readArray(o["unsourcedFacts"], `${path}.unsourcedFacts`, (v, p) => readString(v, p, true)) : [];
  if (disposition === "SUPPORTED" && unsourcedFacts.length > 0) {
    fail(`${path}.disposition`, "an assertion with unsourced facts cannot be SUPPORTED");
  }
  return {
    assertionId: readString(o["assertionId"], `${path}.assertionId`, true),
    line: readInt(o["line"], `${path}.line`),
    code: readString(o["code"], `${path}.code`, true),
    expected: readString(o["expected"], `${path}.expected`),
    quotes: readArray(o["quotes"], `${path}.quotes`, readAuditQuote),
    explanation: readString(o["explanation"], `${path}.explanation`, true),
    disposition,
    unsourcedFacts,
  };
}

function readAuditVerdict(value: unknown, path: string): AuditVerdict {
  const o = readObject(value, path, [
    "candidateSha256",
    "model",
    "assertions",
    "overall",
    "failClosedReason",
    "label",
  ]);
  const assertions = readArray(o["assertions"], `${path}.assertions`, readAssertionAudit);
  assertUnique(
    assertions.map((a) => a.assertionId),
    `${path}.assertions`,
    "assertionId",
  );
  const overall = readEnum(o["overall"], `${path}.overall`, DISPOSITIONS);
  const expectedOverall = overallDisposition(assertions);
  if (overall !== expectedOverall) {
    fail(`${path}.overall`, `must be ${expectedOverall} for these assertions, got ${overall}`);
  }
  const failClosedReason = readNullableString(o["failClosedReason"], `${path}.failClosedReason`);
  if (failClosedReason !== null && overall === "SUPPORTED") {
    fail(`${path}.failClosedReason`, "must be null when overall is SUPPORTED");
  }
  if (o["label"] !== "llm-judgement") fail(`${path}.label`, 'expected "llm-judgement"');
  return {
    candidateSha256: readSha256(o["candidateSha256"], `${path}.candidateSha256`),
    model: readString(o["model"], `${path}.model`, true),
    assertions,
    overall,
    failClosedReason,
    label: "llm-judgement",
  };
}

/** Parse a cluster: 1 to 6 uniquely keyed mutations that all belong to the cluster's method. */
export function parseCluster(input: unknown): ParseResult<Cluster> {
  return guard(() => readCluster(input, "cluster"));
}

/**
 * Parse a Triager brief for `cluster`. Assessments must cover exactly the cluster's mutation keys,
 * once each; `deferReason` is required exactly when the decision is "defer".
 */
export function parseTestBrief(input: unknown, cluster: Cluster): ParseResult<TestBrief> {
  return guard(() => readTestBrief(input, cluster, "brief"));
}

/**
 * Parse an Auditor verdict. `overall` must equal `overallDisposition(assertions)` and a fail-closed
 * reason may not accompany SUPPORTED.
 */
export function parseAuditVerdict(input: unknown): ParseResult<AuditVerdict> {
  return guard(() => readAuditVerdict(input, "audit"));
}
