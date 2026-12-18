/**
 * Finds credential-shaped text in a candidate test. The Writer runs next to real credentials (its own provider key,
 * and whatever lives on the machine), so a candidate that carries something token-shaped is refused and never
 * reaches a log, a certificate or a pull request. Nothing here ever returns the suspicious text itself.
 */

export interface SecretHit {
  /** 1-based line, or null when it is not known. */
  readonly line: number | null;
  /** What it looks like, without the text. */
  readonly what: string;
}

/** A known token prefix followed by enough characters to be a token and not a word. */
const TOKEN_PATTERNS: ReadonlyArray<{ readonly what: string; readonly pattern: RegExp }> = [
  { what: "a GitHub token (ghp_)", pattern: /ghp_[A-Za-z0-9]{8,}/ },
  { what: "a GitHub fine-grained token (github_pat_)", pattern: /github_pat_[A-Za-z0-9_]{8,}/ },
  { what: "an Anthropic key (sk-ant-)", pattern: /sk-ant-[A-Za-z0-9_-]{8,}/ },
  { what: "a SonarQube token (sqp_)", pattern: /sqp_[A-Za-z0-9]{8,}/ },
  { what: "a SonarQube token (squ_)", pattern: /squ_[A-Za-z0-9]{8,}/ },
  { what: "an AWS access key (AKIA)", pattern: /AKIA[0-9A-Z]{8,}/ },
];

/** Longer than this, a word without spaces in a string literal is checked for randomness. */
export const MIN_SECRET_LITERAL_LENGTH = 32;
const MIN_ENTROPY_BITS = 4;
const TOKEN_ALPHABET = /^[A-Za-z0-9+/=_-]+$/;
const HEX_ONLY = /^[0-9a-fA-F]+$/;

/** Known token prefixes anywhere in the text (code, comments, strings), with their lines. */
export function tokenPrefixHits(content: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((text, index) => {
    for (const { what, pattern } of TOKEN_PATTERNS) {
      if (pattern.test(text)) {
        hits.push({ line: index + 1, what });
      }
    }
  });
  return hits;
}

/** Shannon entropy in bits per character. */
export function entropyBits(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  const length = [...text].length;
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

function looksRandom(word: string): boolean {
  return (
    word.length > MIN_SECRET_LITERAL_LENGTH &&
    TOKEN_ALPHABET.test(word) &&
    /[A-Za-z]/.test(word) &&
    /\d/.test(word) &&
    !HEX_ONLY.test(word) &&
    entropyBits(word) >= MIN_ENTROPY_BITS
  );
}

/**
 * Whether the text of a Java string literal (quotes included) holds a long, high-entropy word such as an API key.
 * Hexadecimal words (hashes, digests) are left alone, and so are ordinary sentences and paths.
 */
export function literalLooksSecret(literal: string): boolean {
  const inner = literal.replace(/^"""/, "").replace(/"""$/, "").replace(/^"/, "").replace(/"$/, "");
  return inner.split(/\s+/).some(looksRandom);
}
