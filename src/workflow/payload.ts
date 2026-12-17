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

/** Validates an untrusted payload. Returns every problem found, not just the first. */
export function parsePayload(value: unknown): PayloadResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["payload must be an object"] };
  }
  const verify = value.verify;
  const publish = value.publish;
  let argv: string[] = [];
  let timeoutMs = 0;
  let cwd: string | undefined;
  if (!isRecord(verify)) {
    errors.push("payload.verify must be an object");
  } else {
    const rawArgv = verify.argv;
    if (!Array.isArray(rawArgv) || rawArgv.length === 0 || !rawArgv.every((part) => typeof part === "string" && part !== "")) {
      errors.push("payload.verify.argv must be a non-empty array of non-empty strings");
    } else {
      argv = rawArgv as string[];
    }
    const rawTimeout = verify.timeoutMs;
    if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_VERIFY_TIMEOUT_MS) {
      errors.push(`payload.verify.timeoutMs must be an integer from 1 to ${MAX_VERIFY_TIMEOUT_MS}`);
    } else {
      timeoutMs = rawTimeout;
    }
    if (verify.cwd !== undefined) {
      if (typeof verify.cwd !== "string" || verify.cwd === "") {
        errors.push("payload.verify.cwd must be a non-empty string when present");
      } else {
        cwd = verify.cwd;
      }
    }
  }
  let repoPath = "";
  let commit = "";
  if (!isRecord(publish)) {
    errors.push("payload.publish must be an object");
  } else {
    if (typeof publish.repoPath !== "string" || publish.repoPath === "") {
      errors.push("payload.publish.repoPath must be a non-empty string");
    } else {
      repoPath = publish.repoPath;
    }
    if (typeof publish.commit !== "string" || !COMMIT_PATTERN.test(publish.commit)) {
      errors.push("payload.publish.commit must be 7 to 64 hex characters");
    } else {
      commit = publish.commit;
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    payload: {
      verify: { argv, timeoutMs, ...(cwd === undefined ? {} : { cwd }) },
      publish: { repoPath, commit },
    },
  };
}
