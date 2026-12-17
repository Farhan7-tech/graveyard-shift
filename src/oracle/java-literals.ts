/**
 * Extracts the string literals of a Java source text. Comments and character literals are skipped, escapes
 * are decoded and text blocks are supported. The scanner is deliberately small: it exists so the Auditor can
 * be handed check-digit facts for every literal a candidate test uses.
 */

export interface JavaLiteral {
  readonly value: string;
  /** 1-based line where the literal starts. */
  readonly line: number;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  s: " ",
  '"': '"',
  "'": "'",
  "\\": "\\",
};

class Scanner {
  index = 0;
  line = 1;
  constructor(readonly text: string) {}

  get done(): boolean {
    return this.index >= this.text.length;
  }

  peek(offset = 0): string {
    return this.text.charAt(this.index + offset);
  }

  advance(count = 1): void {
    for (let i = 0; i < count; i += 1) {
      if (this.peek() === "\n") this.line += 1;
      this.index += 1;
    }
  }

  startsWith(prefix: string): boolean {
    return this.text.startsWith(prefix, this.index);
  }
}

function skipLineComment(s: Scanner): void {
  while (!s.done && s.peek() !== "\n") s.advance();
}

function skipBlockComment(s: Scanner): void {
  s.advance(2);
  while (!s.done && !s.startsWith("*/")) s.advance();
  s.advance(2);
}

function skipCharLiteral(s: Scanner): void {
  s.advance();
  while (!s.done && s.peek() !== "'" && s.peek() !== "\n") s.advance(s.peek() === "\\" ? 2 : 1);
  s.advance();
}

function readEscape(s: Scanner): string {
  s.advance();
  const char = s.peek();
  if (char === "u") {
    while (s.peek() === "u") s.advance();
    const hex = s.text.slice(s.index, s.index + 4);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      s.advance(4);
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    return "u";
  }
  if (/[0-7]/.test(char)) {
    let octal = "";
    while (octal.length < 3 && /[0-7]/.test(s.peek()) && Number.parseInt(octal + s.peek(), 8) <= 255) {
      octal += s.peek();
      s.advance();
    }
    return String.fromCodePoint(Number.parseInt(octal, 8));
  }
  s.advance();
  return SIMPLE_ESCAPES[char] ?? char;
}

function readString(s: Scanner): string {
  s.advance();
  let value = "";
  while (!s.done && s.peek() !== '"' && s.peek() !== "\n") {
    if (s.peek() === "\\") {
      value += readEscape(s);
    } else {
      value += s.peek();
      s.advance();
    }
  }
  s.advance();
  return value;
}

/** Text block: strips the common indentation and trailing spaces, as the language specifies. */
function readTextBlock(s: Scanner): string {
  s.advance(3);
  while (!s.done && s.peek() !== "\n") s.advance();
  s.advance();
  let raw = "";
  while (!s.done && !s.startsWith('"""')) {
    if (s.peek() === "\\") {
      raw += s.peek() + s.peek(1);
      s.advance(2);
    } else {
      raw += s.peek();
      s.advance();
    }
  }
  s.advance(3);
  return dedent(raw);
}

/** `line` without trailing spaces and tabs, found by one backward scan. */
function stripTrailingBlanks(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return line.slice(0, end);
}

function dedent(raw: string): string {
  const lines = raw.split("\n");
  const significant = lines.filter((l, i) => l.trim() !== "" || i === lines.length - 1);
  const indents = significant.map((l) => l.length - l.trimStart().length);
  const strip = indents.length === 0 ? 0 : Math.min(...indents);
  const body = lines.map((l) => stripTrailingBlanks(l.slice(Math.min(strip, l.length)))).join("\n");
  return body.replace(/\\(?:\r?\n)/g, "").replace(/\\([ntrbfs"'\\])/g, (_m, c: string) => SIMPLE_ESCAPES[c] ?? c);
}

/** All string literals in source order. Concatenated literals are reported one by one. */
export function extractJavaStringLiterals(source: string): JavaLiteral[] {
  const s = new Scanner(source);
  const found: JavaLiteral[] = [];
  while (!s.done) {
    if (s.startsWith("//")) {
      skipLineComment(s);
    } else if (s.startsWith("/*")) {
      skipBlockComment(s);
    } else if (s.startsWith('"""')) {
      const line = s.line;
      found.push({ value: readTextBlock(s), line });
    } else if (s.peek() === '"') {
      const line = s.line;
      found.push({ value: readString(s), line });
    } else if (s.peek() === "'") {
      skipCharLiteral(s);
    } else {
      s.advance();
    }
  }
  return found;
}
