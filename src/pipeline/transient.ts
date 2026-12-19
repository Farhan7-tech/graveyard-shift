/**
 * Transient model failures: a timeout, a network error, a 5xx or a rate limit is worth another call after a pause;
 * an unusable answer, a spent budget or a configuration error is not.
 */
import { ClaudeCliError } from "../agents/claude-cli-provider.js";

/** Pauses before the first and the second repeat of a call. */
export const TRANSIENT_BACKOFF_MS: readonly number[] = [30_000, 120_000];

const TRANSIENT_TEXT_PATTERNS: readonly RegExp[] = [
  /rate.?limit/i,
  /too many requests/i,
  /overloaded/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway time-?out/i,
  /internal server error/i,
  /\b(?:429|500|502|503|504|529)\b/,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE/i,
  /socket hang up/i,
  /network/i,
  /fetch failed/i,
  /connection (?:reset|refused|error|closed)/i,
  /timed? ?out/i,
];

function looksTransient(text: string): boolean {
  return TRANSIENT_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

const NETWORK_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE"]);

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function cliFailureIsTransient(error: ClaudeCliError): boolean {
  if (error.kind === "timeout") return true;
  if (error.kind !== "exit" && error.kind !== "is_error") return false;
  // A call that stopped at its own cost cap is spent, not unlucky.
  return !/budget/i.test(error.message) && looksTransient(error.message);
}

/** True for a failure that a later call may well not repeat. */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof ClaudeCliError) return cliFailureIsTransient(error);
  const status = statusOf(error);
  if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && NETWORK_CODES.has(code);
}

export interface RetryHooks {
  readonly sleep: (ms: number) => Promise<void>;
  /** Called before each pause with the number of the repeat (1 or 2), the pause and the failure. */
  readonly onRetry: (attempt: number, delayMs: number, error: unknown) => void;
  readonly backoffMs?: readonly number[];
}

/** Calls `call`; a transient failure is repeated after each pause of the backoff, then the last failure is thrown. */
export async function withTransientRetry<T>(call: () => Promise<T>, hooks: RetryHooks): Promise<T> {
  const backoff = hooks.backoffMs ?? TRANSIENT_BACKOFF_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const delay = backoff[attempt];
      if (delay === undefined || !isTransientFailure(error)) throw error;
      hooks.onRetry(attempt + 1, delay, error);
      await hooks.sleep(delay);
    }
  }
}
