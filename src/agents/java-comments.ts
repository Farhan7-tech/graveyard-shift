/**
 * Removes every comment from a Java source text. The Auditor must judge a candidate test by its code, not by the
 * conclusions the Writer or the Triager left in comments, so no comment reaches it.
 *
 * Line numbers are preserved: a line comment loses its text and a block comment keeps the line breaks it spans, so
 * a line number given for the stripped text is the same in the original. String literals, text blocks and
 * character literals are copied as they are (a `//` inside a string is not a comment).
 */

const LINE_BREAK_ESCAPE = /(\\+)u+(002[fFaA]|000[aAdD])/g;

/**
 * Java reads unicode escapes before it tokenises, so `\u002f\u002f` starts a comment. Decodes only the escapes that
 * can start or end a comment (slash, star, line feed, carriage return); an escape counts when it follows an even
 * number of backslashes.
 */
function decodeCommentEscapes(source: string): string {
  return source.replace(LINE_BREAK_ESCAPE, (match: string, slashes: string, hex: string) => {
    if (slashes.length % 2 === 0) return match;
    return slashes.slice(1) + String.fromCodePoint(Number.parseInt(hex, 16));
  });
}

function lineCommentEnd(source: string, start: number): number {
  const end = source.indexOf("\n", start);
  return end < 0 ? source.length : end;
}

function blockCommentEnd(source: string, start: number): number {
  const end = source.indexOf("*/", start + 2);
  return end < 0 ? source.length : end + 2;
}

/** End of a string or character literal that starts at `start`; it stops at a line break like the compiler's error. */
function quotedEnd(source: string, start: number): number {
  const quote = source.charAt(start);
  let i = start + 1;
  while (i < source.length) {
    const char = source.charAt(i);
    if (char === "\\") i += 2;
    else if (char === quote) return i + 1;
    else if (char === "\n") return i;
    else i += 1;
  }
  return source.length;
}

function textBlockEnd(source: string, start: number): number {
  let i = start + 3;
  while (i < source.length) {
    if (source.startsWith('"""', i)) return i + 3;
    i += source.charAt(i) === "\\" ? 2 : 1;
  }
  return source.length;
}

function literalEnd(source: string, start: number): number {
  if (source.startsWith('"""', start)) return textBlockEnd(source, start);
  const char = source.charAt(start);
  return char === '"' || char === "'" ? quotedEnd(source, start) : start + 1;
}

function lineBreaksIn(text: string): string {
  return text.replaceAll(/[^\n]/g, "");
}

/** `source` without comments; line numbers and literals unchanged. */
export function stripJavaComments(source: string): string {
  const text = decodeCommentEscapes(source);
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("//", i)) {
      i = lineCommentEnd(text, i);
    } else if (text.startsWith("/*", i)) {
      const end = blockCommentEnd(text, i);
      out.push(lineBreaksIn(text.slice(i, end)) || " ");
      i = end;
    } else {
      const end = literalEnd(text, i);
      out.push(text.slice(i, end));
      i = end;
    }
  }
  return out.join("");
}
