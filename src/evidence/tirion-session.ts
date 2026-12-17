import { redactDeep, redactSecrets } from "../env.js";

/** Allowlisted permission summary; nothing else from result.permissions is kept. */
export interface TirionPermissions {
  readonly mode: string | null;
  readonly auto_approved: number | null;
  readonly denied: number | null;
}

/** Allowlisted numeric token counts from result.usage.turn. */
export interface TirionUsageTurn {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly reasoning_output_tokens?: number;
  readonly cached_input_tokens?: number;
  readonly cache_write_input_tokens?: number;
}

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
  readonly permissions: TirionPermissions | null;
  readonly usage_turn: TirionUsageTurn | null;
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
  // Code-unit order: deterministic and independent of the machine's locale.
  // Entries come from a Set, so two elements are never equal.
  return [...models].sort((a, b) => (a < b ? -1 : 1));
}

const USAGE_TURN_KEYS = [
  "input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
] as const;

function pickPermissions(value: unknown): TirionPermissions | null {
  if (!isObject(value)) {
    return null;
  }
  return {
    mode: str(value["mode"]),
    auto_approved: num(value["auto_approved"]),
    denied: num(value["denied"]),
  };
}

function pickUsageTurn(value: unknown): TirionUsageTurn | null {
  if (!isObject(value)) {
    return null;
  }
  const picked: { -readonly [K in keyof TirionUsageTurn]: number } = {};
  for (const key of USAGE_TURN_KEYS) {
    const count = num(value[key]);
    if (count !== null) {
      picked[key] = count;
    }
  }
  return picked;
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
    permissions: pickPermissions(result["permissions"]),
    usage_turn: pickUsageTurn(usage["turn"]),
    cost_usd: microsToUsd(session["estimated_usd_micros"]),
    changed_files: sanitizeChangedFiles(input.files),
  };
  return record;
}

/** Serializes a record as one redacted JSON line (without trailing newline). */
export function toJsonLine(record: TirionSessionRecord): string {
  // First layer: redact unescaped leaves and keys. Second layer: redact the
  // serialized text, which also catches tokens that follow an escape like \n.
  return redactSecrets(JSON.stringify(redactDeep(record)));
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
