import { isRecord } from "../json.js";

/** What one work item asks the workflow to do. */
export interface ItemPayload {
  readonly verify: {
    /** Program and arguments; never a shell string. */
    readonly argv: readonly string[];
    readonly timeoutMs: number;
    /** Working directory of the child; defaults to the attempt directory. */
    readonly cwd?: string;
  };
  readonly publish: {
    /** Local Git repository that receives refs/graveyard/<campaign>/<item id>. */
    readonly repoPath: string;
    /** Commit (hex, abbreviated or full) the ref must point to. */
    readonly commit: string;
  };
}

export type PayloadResult =
  | { readonly ok: true; readonly payload: ItemPayload }
  | { readonly ok: false; readonly errors: string[] };

export const MAX_VERIFY_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i;

type VerifyPart = ItemPayload["verify"];
type PublishPart = ItemPayload["publish"];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isValidTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_VERIFY_TIMEOUT_MS;
}

/** Checks payload.verify; problems are appended to `errors` and the part is returned only when it is valid. */
function parseVerify(verify: unknown, errors: string[]): VerifyPart | undefined {
  if (!isRecord(verify)) {
    errors.push("payload.verify must be an object");
    return undefined;
  }
  const before = errors.length;
  const rawArgv = verify.argv;
  const argvValid = Array.isArray(rawArgv) && rawArgv.length > 0 && rawArgv.every(isNonEmptyString);
  if (!argvValid) {
    errors.push("payload.verify.argv must be a non-empty array of non-empty strings");
  }
  const rawTimeout = verify.timeoutMs;
  if (!isValidTimeout(rawTimeout)) {
    errors.push(`payload.verify.timeoutMs must be an integer from 1 to ${MAX_VERIFY_TIMEOUT_MS}`);
  }
  const rawCwd = verify.cwd;
  if (rawCwd !== undefined && !isNonEmptyString(rawCwd)) {
    errors.push("payload.verify.cwd must be a non-empty string when present");
  }
  if (errors.length > before || !argvValid || !isValidTimeout(rawTimeout)) {
    return undefined;
  }
  return { argv: rawArgv as string[], timeoutMs: rawTimeout, ...(isNonEmptyString(rawCwd) ? { cwd: rawCwd } : {}) };
}

/** Checks payload.publish; problems are appended to `errors` and the part is returned only when it is valid. */
function parsePublish(publish: unknown, errors: string[]): PublishPart | undefined {
  if (!isRecord(publish)) {
    errors.push("payload.publish must be an object");
    return undefined;
  }
  const { repoPath, commit } = publish;
  if (!isNonEmptyString(repoPath)) {
    errors.push("payload.publish.repoPath must be a non-empty string");
  }
  if (typeof commit !== "string" || !COMMIT_PATTERN.test(commit)) {
    errors.push("payload.publish.commit must be 7 to 64 hex characters");
  }
  if (!isNonEmptyString(repoPath) || typeof commit !== "string" || !COMMIT_PATTERN.test(commit)) {
    return undefined;
  }
  return { repoPath, commit };
}

/** Validates an untrusted payload. Returns every problem found, not just the first. */
export function parsePayload(value: unknown): PayloadResult {
  if (!isRecord(value)) {
    return { ok: false, errors: ["payload must be an object"] };
  }
  const errors: string[] = [];
  const verify = parseVerify(value.verify, errors);
  const publish = parsePublish(value.publish, errors);
  if (errors.length > 0 || verify === undefined || publish === undefined) {
    return { ok: false, errors };
  }
  return { ok: true, payload: { verify, publish } };
}
