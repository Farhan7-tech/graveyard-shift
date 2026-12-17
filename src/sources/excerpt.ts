/**
 * Relevant excerpts of long reference texts. A model never gets more than a fixed number of characters of any one
 * reference: the lines (table rows, paragraphs) that match the literals of the test and the terms of the class are
 * shown with their line numbers, and the gaps are marked. Quote verification stays on the full text, so an excerpt
 * only decides what the model sees, never what counts as a real quote.
 */
import { extractJavaStringLiterals } from "../oracle/java-literals.js";

/** A word or code to look for, with the weight of a hit. */
export interface Term {
  readonly text: string;
  readonly weight: number;
}

export interface Excerpt {
  /** What is shown: the text itself when it is short, else the numbered matching lines. */
  readonly text: string;
  readonly totalLines: number;
  readonly shownLines: number;
  /** True when lines were left out. */
  readonly partial: boolean;
}

/** Longest line shown; a longer line is cut and marked. */
export const MAX_EXCERPT_LINE_CHARS = 1200;
/** Most terms used for one document, so the matching stays cheap. */
const MAX_TERMS = 400;
const MAX_LITERAL_CHARS = 200;
const SHORT_TERM_CHARS = 3;
const CONTEXT_LINE = /^(==|\[header\])/;
const GENERIC_WORDS: ReadonlySet<string> = new Set(["Validator", "Check", "Digit", "Code", "Test", "Tests", "Routines", "Abstract"]);

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Matches the term as a whole token: short codes case-sensitively, longer words in any case. */
function termPattern(term: string): RegExp {
  const flags = term.length > SHORT_TERM_CHARS ? "i" : "";
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, flags);
}

function addTerm(terms: Map<string, number>, text: string, weight: number): void {
  const key = text.trim();
  if (key.length < 2 || terms.size >= MAX_TERMS) return;
  terms.set(key, Math.max(terms.get(key) ?? 0, weight));
}

function addLiteralTerms(terms: Map<string, number>, value: string): void {
  addTerm(terms, value, 3);
  const prefix = /^[A-Za-z]{2,}/.exec(value)?.[0];
  if (prefix !== undefined) addTerm(terms, prefix, 3);
  for (const word of value.match(/[A-Za-z]{3,}/g) ?? []) addTerm(terms, word, 2);
}

/** Words of a class name, split at case changes: "ISINCheckDigit" gives "ISIN", "Check", "Digit". */
export function classWords(simpleName: string): string[] {
  const words = simpleName.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
  return words.filter((w) => w.length >= SHORT_TERM_CHARS && !GENERIC_WORDS.has(w));
}

/** The terms that make a line of a reference relevant: the test's string literals and the class's own words. */
export function relevanceTerms(candidateContent: string, simpleClassName: string): Term[] {
  const terms = new Map<string, number>();
  for (const literal of extractJavaStringLiterals(candidateContent)) {
    if (literal.value !== "" && literal.value.length <= MAX_LITERAL_CHARS) addLiteralTerms(terms, literal.value);
  }
  for (const word of classWords(simpleClassName)) addTerm(terms, word, 1);
  return [...terms.entries()].map(([text, weight]) => ({ text, weight }));
}

function scoreLines(lines: readonly string[], terms: readonly Term[]): number[] {
  const patterns = terms.map((t) => ({ pattern: termPattern(t.text), weight: t.weight }));
  return lines.map((line) => patterns.reduce((sum, p) => (p.pattern.test(line) ? sum + p.weight : sum), 0));
}

function shown(raw: string): string {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  return line.length <= MAX_EXCERPT_LINE_CHARS ? line : `${line.slice(0, MAX_EXCERPT_LINE_CHARS)} [line cut]`;
}

function rendered(lineNumber: number, line: string): string {
  return `${String(lineNumber).padStart(5)}| ${shown(line)}`;
}

/** Line indexes in the order they are chosen: best score first, earlier lines first among equals. */
function rankedMatches(scores: readonly number[]): number[] {
  return scores
    .map((score, index) => ({ score, index }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.index);
}

/** The nearest earlier heading or table header of a line, or -1. */
function contextOf(lines: readonly string[], index: number): number {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (CONTEXT_LINE.test(lines[i] ?? "")) return i;
  }
  return -1;
}

function choose(lines: readonly string[], scores: readonly number[], maxChars: number): Set<number> {
  const chosen = new Set<number>();
  let used = 0;
  const take = (index: number): boolean => {
    if (chosen.has(index)) return true;
    const cost = rendered(index + 1, lines[index] ?? "").length + 1;
    if (used + cost > maxChars) return false;
    chosen.add(index);
    used += cost;
    return true;
  };
  for (const index of rankedMatches(scores)) {
    const context = contextOf(lines, index);
    if (context >= 0 && !chosen.has(context)) take(context);
    take(index);
  }
  if (chosen.size === 0) {
    // Nothing matched: the opening of the text is the best remaining guess.
    let index = 0;
    while (index < lines.length && take(index)) index += 1;
  }
  return chosen;
}

function gap(from: number, to: number): string {
  return from === to ? `      (line ${from} not shown)` : `      (lines ${from}-${to} not shown)`;
}

function renderChosen(lines: readonly string[], chosen: ReadonlySet<number>): string {
  const out: string[] = [];
  let previous = -1;
  for (const index of [...chosen].sort((a, b) => a - b)) {
    if (index > previous + 1) out.push(gap(previous + 2, index));
    out.push(rendered(index + 1, lines[index] ?? ""));
    previous = index;
  }
  if (previous < lines.length - 1) out.push(gap(previous + 2, lines.length));
  return out.join("\n");
}

/**
 * The text itself when it has at most `maxChars` characters, otherwise the best-matching numbered lines that fit.
 * Line numbers count `\n` the same way quote verification does.
 */
export function excerptText(text: string, terms: readonly Term[], maxChars: number): Excerpt {
  const lines = text.split("\n");
  if (text.length <= maxChars) return { text, totalLines: lines.length, shownLines: lines.length, partial: false };
  const chosen = choose(lines, scoreLines(lines, terms), maxChars);
  return { text: renderChosen(lines, chosen), totalLines: lines.length, shownLines: chosen.size, partial: true };
}
