/**
 * Environment helpers shared by every future Omega-to-Tirion call.
 */

/** Variable that breaks Tirion's provider calls when inherited from Claude Code. */
const STRIPPED_VARIABLE = "ANTHROPIC_BASE_URL";

/**
 * Returns a copy of `source` without ANTHROPIC_BASE_URL, for use as the
 * environment of a Tirion child process. Key matching is case-insensitive
 * because Windows environment variable names are case-insensitive.
 * The source object is never mutated.
 */
export function tirionChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === STRIPPED_VARIABLE) {
      continue;
    }
    copy[key] = value;
  }
  return copy;
}

const REDACTED = "[REDACTED]";

const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** Token-shaped patterns, replaced whole by the redaction marker. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // Anthropic, OpenAI and similar sk- keys (sk-ant-..., sk-proj-...).
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // GitHub fine-grained personal access tokens.
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // GitHub classic tokens: ghp_, gho_, ghu_, ghs_, ghr_.
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  // SonarQube tokens: project, user and analysis tokens.
  /\bsq[pua]_[A-Za-z0-9]{20,}/g,
];

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

/** Removes secret-shaped substrings from text destined for logs or evidence files. */
export function redactSecrets(text: string): string {
  let result = text.replace(PEM_PRIVATE_KEY, REDACTED);
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result.replace(BEARER, `Bearer ${REDACTED}`);
}
