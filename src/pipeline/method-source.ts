/**
 * Finds the source text of the method a cluster belongs to, with line numbers, from the class source at the base
 * commit. It reads the tokens of the file (so braces in strings and comments do not count) and picks the declaration
 * that encloses the mutated lines. When no declaration is found (a lambda, a generated method) it falls back to the
 * lines around the mutations.
 */
import { tokenizeJava, type JavaComment, type JavaToken } from "../verify/candidate-policy.js";

const WINDOW_LINES = 15;
const MAX_LINES = 400;

interface Region {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine: number;
  readonly endLine: number;
}

function simpleClassName(className: string): string {
  const last = className.slice(className.lastIndexOf(".") + 1);
  return last.slice(last.lastIndexOf("$") + 1);
}

function matching(tokens: readonly JavaToken[], open: number, openText: string, closeText: string): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const t = tokens[i]?.text;
    if (t === openText) depth += 1;
    else if (t === closeText) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function headStart(tokens: readonly JavaToken[], at: number): number {
  let i = at;
  while (i > 0) {
    const previous = tokens[i - 1];
    if (previous === undefined) break;
    if (previous.kind === "punct" && [";", "{", "}"].includes(previous.text)) break;
    i -= 1;
  }
  return i;
}

function bodyOpen(tokens: readonly JavaToken[], afterParen: number): number {
  for (let i = afterParen; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t?.kind === "punct" && t.text === "{") return i;
    if (t?.kind === "punct" && t.text === ";") return -1;
  }
  return -1;
}

function withLeadingComment(source: string, comments: readonly JavaComment[], offset: number): number {
  let start = offset;
  for (const comment of [...comments].reverse()) {
    if (comment.end <= start && /^\s*$/.test(source.slice(comment.end, start))) start = comment.start;
  }
  return start;
}

function regionOf(source: string, tokens: readonly JavaToken[], comments: readonly JavaComment[], nameIndex: number, bodyIndex: number): Region | null {
  const close = matching(tokens, bodyIndex, "{", "}");
  const first = tokens[headStart(tokens, nameIndex)];
  const last = tokens[close];
  if (close < 0 || first === undefined || last === undefined) return null;
  const startOffset = withLeadingComment(source, comments, first.start);
  const startLine = source.slice(0, startOffset).split("\n").length;
  return { startOffset, endOffset: last.end, startLine, endLine: last.line };
}

function declarations(source: string, method: string, className: string): Region[] {
  const lexed = tokenizeJava(source);
  if (lexed.error !== null) return [];
  const { tokens, comments } = lexed;
  const regions: Region[] = [];
  if (method === "<clinit>") {
    tokens.forEach((t, i) => {
      if (t.text === "static" && tokens[i + 1]?.text === "{") {
        const region = regionOf(source, tokens, comments, i, i + 1);
        if (region !== null) regions.push(region);
      }
    });
    return regions;
  }
  const name = method === "<init>" ? simpleClassName(className) : method;
  tokens.forEach((t, i) => {
    if (t.kind !== "ident" || t.text !== name || tokens[i + 1]?.text !== "(") return;
    const closeParen = matching(tokens, i + 1, "(", ")");
    if (closeParen < 0) return;
    const open = bodyOpen(tokens, closeParen + 1);
    if (open < 0) return;
    const region = regionOf(source, tokens, comments, i, open);
    if (region !== null) regions.push(region);
  });
  return regions;
}

function numbered(source: string, startLine: number, endLine: number): string {
  const lines = source.split("\n");
  const from = Math.max(1, startLine);
  const to = Math.min(lines.length, endLine, from + MAX_LINES - 1);
  const out: string[] = [];
  for (let n = from; n <= to; n += 1) out.push(`${n}: ${(lines[n - 1] ?? "").replace(/\r$/, "")}`);
  return out.join("\n");
}

/** The method's source with line numbers; `lines` are the mutated line numbers of the cluster. */
export function extractMethodSource(source: string, method: string, className: string, lines: readonly number[]): string {
  const regions = declarations(source, method, className);
  const enclosing = regions.find((r) => lines.some((l) => l >= r.startLine && l <= r.endLine));
  const chosen = enclosing ?? regions[0];
  if (chosen !== undefined) return numbered(source, chosen.startLine, chosen.endLine);
  const low = Math.min(...lines, Number.MAX_SAFE_INTEGER);
  const high = Math.max(...lines, 0);
  if (lines.length === 0) return numbered(source, 1, WINDOW_LINES * 2);
  return numbered(source, low - WINDOW_LINES, high + WINDOW_LINES);
}
