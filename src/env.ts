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

/**
 * Start-of-token guard. A token must not continue an alphanumeric run, but it may
 * directly follow a JSON escape such as \n, \t or \u000a (serialized text puts the
 * letter of the escape right before the token, which a plain \b would not allow).
 */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\x5c[nrtbf])|(?<=\x5cu[0-9a-fA-F]{4}))`;

/** Token-shaped patterns, replaced whole by the redaction marker. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // Anthropic, OpenAI and similar sk- keys (sk-ant-..., sk-proj-...).
  new RegExp(String.raw`${START}sk-[\w-]{16,}`, "g"),
  // GitHub fine-grained personal access tokens.
  new RegExp(String.raw`${START}github_pat_\w{20,}`, "g"),
  // GitHub classic tokens: ghp_, gho_, ghu_, ghs_, ghr_.
  new RegExp(`${START}gh[pousr]_[A-Za-z0-9]{20,}`, "g"),
  // SonarQube tokens: project, user and analysis tokens.
  new RegExp(`${START}sq[pua]_[A-Za-z0-9]{20,}`, "g"),
];

const BEARER = new RegExp(String.raw`${START}Bearer\s+[\w.~+/=-]{8,}`, "gi");

/** Removes secret-shaped substrings from text destined for logs or evidence files. */
export function redactSecrets(text: string): string {
  let result = text.replace(PEM_PRIVATE_KEY, REDACTED);
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result.replace(BEARER, `Bearer ${REDACTED}`);
}

/**
 * Returns a copy of `value` with every string leaf and every object key passed
 * through redactSecrets. Arrays and nested objects are walked; other values are
 * returned unchanged. Call before JSON.stringify so secrets are seen unescaped.
 */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactDeep(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redactSecrets(key), redactDeep(item)]),
    );
  }
  return value;
}
