/**
 * Pulls comments out of Java source: Javadoc blocks (with the declaration each documents) and ordinary
 * comments. String and character literals are skipped so "//" inside a literal is never taken for a comment.
 */

export interface JavadocBlock {
  /** 1-based line where the comment starts. */
  readonly line: number;
  /** The declaration the comment precedes, whitespace collapsed (empty at end of file). */
  readonly declaration: string;
  /** Comment text without the comment markers and line stars. */
  readonly text: string;
}

export interface SourceComment {
  readonly line: number;
  readonly text: string;
}

/** The pieces of a token, tried in this order: text block, string, character, block comment, line comment. */
const TOKEN_PARTS = [
  String.raw`"""[\s\S]*?"""`,
  String.raw`"(?:[^"\\\n]|\\.)*"`,
  String.raw`'(?:[^'\\\n]|\\.)*'`,
  String.raw`\/\*[\s\S]*?\*\/`,
  String.raw`\/\/[^\n]*`,
];
const TOKEN = new RegExp(TOKEN_PARTS.join("|"), "g");
const LICENSE_HINT = /Licensed to the Apache Software Foundation|Apache License, Version 2\.0/;
const MAX_DECLARATION_CHARS = 200;

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (source.codePointAt(i) === 10) line += 1;
  return line;
}

function stripBlockMarkers(comment: string, opener: "/**" | "/*"): string {
  const inner = comment.slice(opener.length, comment.endsWith("*/") ? -2 : undefined);
  return inner
    .split("\n")
    .map((l) => l.replace(/^\s*\*+ ?/, "").trimEnd())
    .join("\n")
    .trim();
}

function declarationAfter(source: string, offset: number): string {
  let rest = source.slice(offset);
  for (;;) {
    rest = rest.trimStart();
    if (!rest.startsWith("@")) break;
    const newline = rest.indexOf("\n");
    rest = newline < 0 ? "" : rest.slice(newline + 1);
  }
  const stop = rest.search(/[{;=]/);
  const head = stop < 0 ? rest : rest.slice(0, stop);
  return head.slice(0, MAX_DECLARATION_CHARS).replace(/\s+/g, " ").trim();
}

interface Scanned {
  readonly javadoc: JavadocBlock[];
  readonly comments: SourceComment[];
}

function scan(source: string): Scanned {
  const javadoc: JavadocBlock[] = [];
  const comments: SourceComment[] = [];
  for (const match of source.matchAll(TOKEN)) {
    const token = match[0];
    const offset = match.index;
    if (token.startsWith("/**") && token !== "/**/") {
      javadoc.push({
        line: lineOf(source, offset),
        declaration: declarationAfter(source, offset + token.length),
        text: stripBlockMarkers(token, "/**"),
      });
    } else if (token.startsWith("/*")) {
      if (!LICENSE_HINT.test(token)) comments.push({ line: lineOf(source, offset), text: stripBlockMarkers(token, "/*") });
    } else if (token.startsWith("//")) {
      comments.push({ line: lineOf(source, offset), text: token.slice(2).trim() });
    }
  }
  return { javadoc, comments };
}

/** Every Javadoc block in source order. */
export function extractJavadoc(source: string): JavadocBlock[] {
  return scan(source).javadoc;
}

/** Every non-Javadoc comment in source order, the license header excluded. */
export function extractSourceComments(source: string): SourceComment[] {
  return scan(source).comments.filter((c) => c.text !== "");
}

/** The Javadoc blocks as one text: each block headed by the declaration it documents. */
export function renderJavadoc(blocks: readonly JavadocBlock[]): string {
  return blocks.map((b) => `Javadoc of ${b.declaration === "" ? "(end of file)" : b.declaration}\n${b.text}`).join("\n\n");
}

export function renderComments(comments: readonly SourceComment[]): string {
  return comments.map((c) => c.text).join("\n");
}
