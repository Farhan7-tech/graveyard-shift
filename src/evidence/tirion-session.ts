import { redactSecrets } from "../env.js";

/** One sanitized line of evidence/tirion-sessions.jsonl. */
export interface TirionSessionRecord {
  readonly task: string;
  readonly session_id: string;
  readonly started: string;
  readonly finished: string;
  readonly outcome_status: string | null;
  readonly exit_code: number | null;
  readonly configured_model: string | null;
  readonly effective_model: string | null;
  /** Sorted unique served_model values across all provider requests; [] when absent. */
  readonly served_models: readonly string[];
  readonly tool_calls: {
    readonly calls: number | null;
    readonly successes: number | null;
    readonly errors: number | null;
    readonly denials: number | null;
  };
  readonly permissions: unknown;
  readonly usage_turn: unknown;
  readonly cost_usd: number | null;
  readonly changed_files: readonly string[];
}

export interface RecordInputs {
  readonly task: string;
  readonly started: string;
  readonly finished: string;
  readonly files: readonly string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{1,2}|~)/;

/** Drops absolute paths and parent traversal; keeps repo-relative paths with forward slashes. */
export function sanitizeChangedFiles(files: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of files) {
    const file = raw.trim().replaceAll("\\", "/");
    if (file === "" || ABSOLUTE_PATH.test(file) || file.split("/").includes("..")) {
      continue;
    }
    out.push(file);
  }
  return out;
}

/** Sorted unique non-empty served_model values from usage.session.provider_requests[]. */
export function servedModels(providerRequests: unknown): string[] {
  if (!Array.isArray(providerRequests)) {
    return [];
  }
  const models = new Set<string>();
  for (const request of providerRequests) {
    if (isObject(request)) {
      const model = str(request["served_model"]);
      if (model !== null) {
        models.add(model);
      }
    }
  }
  return [...models].sort();
}

/** Converts micro-USD to USD, or null when absent. Never guesses. */
export function microsToUsd(micros: unknown): number | null {
  const value = num(micros);
  return value === null ? null : value / 1_000_000;
}

/**
 * Pure transformation from a Tirion result-json object (schema_version 1) to an
 * evidence record. Does not copy final_text or local paths.
 */
export function buildTirionSessionRecord(result: unknown, input: RecordInputs): TirionSessionRecord {
  if (!isObject(result)) {
    throw new Error("Tirion result must be a JSON object");
  }
  if (result["schema_version"] !== 1) {
    throw new Error(`Unsupported Tirion result schema_version: ${String(result["schema_version"])}`);
  }
  const sessionId = str(result["session_id"]);
  if (sessionId === null) {
    throw new Error("Tirion result has no session_id");
  }
  if (!ISO_UTC.test(input.started) || !ISO_UTC.test(input.finished)) {
    throw new Error("started and finished must be ISO UTC timestamps ending in Z");
  }
  if (input.task.trim() === "") {
    throw new Error("task label must not be empty");
  }
  const outcome = isObject(result["outcome"]) ? result["outcome"] : {};
  const tools = isObject(result["tools"]) ? result["tools"] : {};
  const usage = isObject(result["usage"]) ? result["usage"] : {};
  const session = isObject(usage["session"]) ? usage["session"] : {};

  const record: TirionSessionRecord = {
    task: input.task,
    session_id: sessionId,
    started: input.started,
    finished: input.finished,
    outcome_status: str(outcome["status"]),
    exit_code: num(result["exit_code"]),
    configured_model: str(result["configured_model"]),
    effective_model: str(result["effective_model"]),
    served_models: servedModels(session["provider_requests"]),
    tool_calls: {
      calls: num(tools["calls"]),
      successes: num(tools["successes"]),
      errors: num(tools["errors"]),
      denials: num(tools["denials"]),
    },
    permissions: result["permissions"] ?? null,
    usage_turn: usage["turn"] ?? null,
    cost_usd: microsToUsd(session["estimated_usd_micros"]),
    changed_files: sanitizeChangedFiles(input.files),
  };
  return record;
}

/** Serializes a record as one redacted JSON line (without trailing newline). */
export function toJsonLine(record: TirionSessionRecord): string {
  return redactSecrets(JSON.stringify(record));
}

/** True when `existingJsonl` already holds a record with this session_id. */
export function hasSession(existingJsonl: string, sessionId: string): boolean {
  for (const line of existingJsonl.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (isObject(parsed) && parsed["session_id"] === sessionId) {
        return true;
      }
    } catch {
      // A malformed line cannot match; ignore it.
    }
  }
  return false;
}
