/**
 * Quote verification. A quote counts as present when, after normalising whitespace and Javadoc line stars
 * on both sides, it occurs verbatim (case-sensitive) in the document. This proves the text exists; whether it
 * supports an assertion is a separate judgement.
 */
import type { SourceDoc } from "../contracts.js";

/** Shortest quote that is accepted, in normalised characters. */
export const MIN_QUOTE_CHARS = 12;

export interface QuotePosition {
  /** Offset of the first quoted character in the original document text. */
  readonly start: number;
  /** Offset just past the last quoted character in the original text. */
  readonly end: number;
  /** 1-based line of the first quoted character. */
  readonly line: number;
}

interface Normalised {
  readonly text: string;
  /** For each normalised character, its offset in the original text. */
  readonly origin: readonly number[];
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

// Length of the Javadoc decoration (opener, star or closer) at the start of a line; 0 when there is none.
function decorationLength(raw: string, index: number): number {
  if (raw.startsWith("/**", index)) return 3;
  if (raw.startsWith("*/", index)) return 2;
  return raw.charAt(index) === "*" ? 1 : 0;
}

/**
 * Collapses every whitespace run to one space, trims, and drops Javadoc decoration: a `/**` or `*` (and the
 * closing `*` + `/`) that begins a line is removed so wrapped Javadoc lines join into plain prose.
 */
function normalise(raw: string): Normalised {
  const chars: string[] = [];
  const origin: number[] = [];
  let atLineStart = true;
  let pendingSpace = false;
  let i = 0;
  while (i < raw.length) {
    const char = raw.charAt(i);
    if (isWhitespace(char)) {
      atLineStart = atLineStart || char === "\n";
      pendingSpace = true;
      i += 1;
      continue;
    }
    const marker = atLineStart ? decorationLength(raw, i) : 0;
    if (marker > 0) {
      i += marker;
      pendingSpace = true;
      continue;
    }
    atLineStart = false;
    if (pendingSpace && chars.length > 0) {
      chars.push(" ");
      origin.push(i);
    }
    pendingSpace = false;
    chars.push(char);
    origin.push(i);
    i += 1;
  }
  return { text: chars.join(""), origin };
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (text.charAt(i) === "\n") line += 1;
  return line;
}

/** Position of `quote` in `doc`, or null when it is too short or not found. */
export function verifyQuote(doc: Pick<SourceDoc, "text">, quote: string): QuotePosition | null {
  const wanted = normalise(quote).text;
  if (wanted.length < MIN_QUOTE_CHARS) return null;
  const haystack = normalise(doc.text);
  const index = haystack.text.indexOf(wanted);
  if (index < 0) return null;
  const start = haystack.origin[index] ?? 0;
  const last = haystack.origin[index + wanted.length - 1] ?? start;
  return { start, end: last + 1, line: lineAt(doc.text, start) };
}
