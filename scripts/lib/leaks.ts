/**
 * What must never be published: credential-shaped strings and absolute home paths. Shared by the run-log sanitizer
 * and the certificate export, so both apply the same definition.
 */

/**
 * Start-of-token guard. A token must not continue an alphanumeric run, but it may directly follow a JSON escape such as
 * \n, \t or \u000a (serialized text puts the letter of the escape right before the token).
 */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\x5c[nrtbf])|(?<=\x5cu[0-9a-fA-F]{4}))`;

export interface CredentialRule {
  readonly id: string;
  readonly pattern: RegExp;
}

/** Patterns of strings that look like a credential. Not global: they are only used to ask "is there one". */
export const CREDENTIAL_RULES: readonly CredentialRule[] = [
  { id: "anthropic-or-openai-key", pattern: new RegExp(String.raw`${START}sk-[\w-]{16,}`) },
  { id: "github-fine-grained-token", pattern: new RegExp(String.raw`${START}github_pat_\w{20,}`) },
  { id: "github-token", pattern: new RegExp(String.raw`${START}gh[pousr]_[A-Za-z0-9]{20,}`) },
  { id: "sonarqube-token", pattern: new RegExp(String.raw`${START}sq[pua]_[A-Za-z0-9]{20,}`) },
  { id: "bearer-token", pattern: new RegExp(String.raw`${START}Bearer\s+[A-Za-z0-9._~+/=-]{8,}`, "i") },
  { id: "aws-access-key-id", pattern: new RegExp(String.raw`${START}(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16}(?![A-Z0-9])`) },
  { id: "aws-secret-access-key", pattern: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{20,}/i },
  { id: "private-key-block", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

/** The ids of the credential rules that match `text`. */
export function credentialRulesIn(text: string): string[] {
  return CREDENTIAL_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.id);
}

// A path separator as it can appear in raw JSON text, also in JSON nested in a JSON string: "/", one or more
// backslashes ("\", "\\", "\\\\"), or backslashes followed by "/".
const SEP = String.raw`(?:\\+/?|/)`;
// A user name: no separator, quote, whitespace or reserved path character; a JSON \uXXXX escape counts as one character.
const USER = String.raw`(?:\\+u[0-9a-fA-F]{4}|[^\\/"'\s:*?<>|])+`;
const NOT_AFTER_WORD = String.raw`(?<![\w.~-])`;

/** C:\Users\<user>, C:/Users/<user>, /mnt/c/Users/<user> and /c/Users/<user>, in plain and JSON-escaped form. */
const WINDOWS_HOME_SOURCE = String.raw`(?:[A-Za-z]:|${NOT_AFTER_WORD}/mnt/[A-Za-z]|${NOT_AFTER_WORD}/[A-Za-z](?=/Users/))${SEP}Users${SEP}${USER}`;
/** /home/<user> and /Users/<user>, in plain and JSON-escaped form. */
const UNIX_HOME_SOURCE = String.raw`${NOT_AFTER_WORD}(?:\\+/|/)(?:home|Users)${SEP}${USER}`;
/** Private host names such as ip-10-0-12-34. */
const HOST_SOURCE = String.raw`(?<![A-Za-z0-9])ip-\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}(?!\d)`;

export interface ReplacementRule {
  readonly id: string;
  readonly description: string;
  readonly placeholder: string;
  /** A fresh global expression per call, so no lastIndex is ever shared. */
  readonly expression: () => RegExp;
}

/** The order matters: the Windows form is replaced before the Unix form so `C:/Users/x` is one match. */
export const REPLACEMENT_RULES: readonly ReplacementRule[] = [
  {
    id: "windows-home-path",
    description: "C:\\Users\\<user> (also C:/Users, /mnt/c/Users, /c/Users and JSON-escaped forms) -> <HOME>",
    placeholder: "<HOME>",
    expression: () => new RegExp(WINDOWS_HOME_SOURCE, "gi"),
  },
  {
    id: "unix-home-path",
    description: "/home/<user> and /Users/<user> (also JSON-escaped forms) -> <HOME>",
    placeholder: "<HOME>",
    expression: () => new RegExp(UNIX_HOME_SOURCE, "g"),
  },
  {
    id: "private-host-name",
    description: "ip-<digits>-<digits>-<digits>-<digits> -> <HOST>",
    placeholder: "<HOST>",
    expression: () => new RegExp(HOST_SOURCE, "g"),
  },
];

/** The ids of the home-path rules that match `text` (a private host name is not a path and is not counted here). */
export function homePathRulesIn(text: string): string[] {
  return REPLACEMENT_RULES.filter((rule) => rule.placeholder === "<HOME>" && rule.expression().test(text)).map((rule) => rule.id);
}
