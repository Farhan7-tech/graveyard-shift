/**
 * Static policy for a Writer's candidate test file. Everything here works on a token stream from a small Java
 * tokenizer, so comments and string literals can never hide a banned construct or fake one. Nothing is a pass
 * unless every rule is checked and clean: input that cannot be tokenized or parsed is a rejection.
 */
import { createHash } from "node:crypto";
import type { Candidate, PolicyFinding } from "../contracts.js";
import { literalLooksSecret, MIN_SECRET_LITERAL_LENGTH, tokenPrefixHits } from "./candidate-secrets.js";

// ---------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------

export type TokenKind = "ident" | "number" | "string" | "char" | "punct";

export interface JavaToken {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** 1-based line of the first character. */
  readonly line: number;
}

export interface JavaComment {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

export interface TokenizeResult {
  readonly tokens: readonly JavaToken[];
  readonly comments: readonly JavaComment[];
  readonly error: { readonly message: string; readonly line: number } | null;
}

class LexError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

const PUNCTUATORS: readonly string[] = [
  ">>>=",
  "<<=",
  ">>=",
  "...",
  "->",
  "::",
  "++",
  "--",
  "&&",
  "||",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
];

const IDENTIFIER_PART = /[\p{L}\p{N}\p{Mn}\p{Mc}\p{Pc}$]/u;
const IDENTIFIER_START = /[\p{L}\p{Nl}$_]/u;

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isAsciiWord(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

class Lexer {
  private pos = 0;
  private line = 1;
  readonly tokens: JavaToken[] = [];
  readonly comments: JavaComment[] = [];

  constructor(private readonly src: string) {}

  run(): TokenizeResult {
    try {
      while (this.pos < this.src.length) {
        this.step();
      }
      return { tokens: this.tokens, comments: this.comments, error: null };
    } catch (error) {
      if (error instanceof LexError) {
        return { tokens: this.tokens, comments: this.comments, error: { message: error.message, line: error.line } };
      }
      throw error;
    }
  }

  private peek(offset = 0): string | undefined {
    return this.src[this.pos + offset];
  }

  private add(kind: TokenKind, start: number, startLine: number): void {
    this.tokens.push({ kind, text: this.src.slice(start, this.pos), start, end: this.pos, line: startLine });
  }

  /** Moves one character forward, counting lines. */
  private advance(): void {
    if (this.src[this.pos] === "\n") {
      this.line += 1;
    }
    this.pos += 1;
  }

  private step(): void {
    const ch = this.src[this.pos] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      this.advance();
    } else if (this.src.startsWith("//", this.pos)) {
      this.lineComment();
    } else if (this.src.startsWith("/*", this.pos)) {
      this.blockComment();
    } else if (ch === '"') {
      if (this.src.startsWith('"""', this.pos)) {
        this.textBlock();
      } else {
        this.stringLiteral();
      }
    } else if (ch === "'") {
      this.charLiteral();
    } else if (isDigit(ch) || (ch === "." && isDigit(this.peek(1)))) {
      this.number();
    } else if (IDENTIFIER_START.test(String.fromCodePoint(this.src.codePointAt(this.pos) ?? 0))) {
      this.identifier();
    } else {
      this.punctuator();
    }
  }

  private lineComment(): void {
    const start = this.pos;
    const startLine = this.line;
    while (this.pos < this.src.length && this.src[this.pos] !== "\n") {
      this.pos += 1;
    }
    this.comments.push({ text: this.src.slice(start, this.pos), start, end: this.pos, line: startLine });
  }

  private blockComment(): void {
    const start = this.pos;
    const startLine = this.line;
    const close = this.src.indexOf("*/", this.pos + 2);
    if (close === -1) {
      throw new LexError("unterminated comment", startLine);
    }
    while (this.pos < close + 2) {
      this.advance();
    }
    this.comments.push({ text: this.src.slice(start, this.pos), start, end: this.pos, line: startLine });
  }

  private stringLiteral(): void {
    const start = this.pos;
    const startLine = this.line;
    this.pos += 1;
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined || ch === "\n" || ch === "\r") {
        throw new LexError("unterminated string literal", startLine);
      }
      if (ch === "\\") {
        this.pos += 2;
      } else if (ch === '"') {
        this.pos += 1;
        break;
      } else {
        this.pos += 1;
      }
    }
    this.add("string", start, startLine);
  }

  private textBlock(): void {
    const start = this.pos;
    const startLine = this.line;
    this.pos += 3;
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t" || this.src[this.pos] === "\f") {
      this.pos += 1;
    }
    if (this.src[this.pos] !== "\n" && this.src[this.pos] !== "\r") {
      throw new LexError("a text block must start with a line break after its opening quotes", startLine);
    }
    for (;;) {
      if (this.pos >= this.src.length) {
        throw new LexError("unterminated text block", startLine);
      }
      if (this.src[this.pos] === "\\") {
        this.advance();
        this.advance();
      } else if (this.src.startsWith('"""', this.pos)) {
        this.pos += 3;
        break;
      } else {
        this.advance();
      }
    }
    this.add("string", start, startLine);
  }

  private charLiteral(): void {
    const start = this.pos;
    const startLine = this.line;
    this.pos += 1;
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined || ch === "\n" || ch === "\r") {
        throw new LexError("unterminated character literal", startLine);
      }
      if (ch === "\\") {
        this.pos += 2;
      } else if (ch === "'") {
        this.pos += 1;
        break;
      } else {
        this.pos += 1;
      }
    }
    this.add("char", start, startLine);
  }

  private number(): void {
    const start = this.pos;
    const startLine = this.line;
    const hex = /^0[xX]/.test(this.src.slice(start, start + 2));
    const exponent = hex ? "pP" : "eE";
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined) {
        break;
      }
      const previous = this.src[this.pos - 1] ?? "";
      if (isAsciiWord(ch)) {
        this.pos += 1;
      } else if (ch === "." && isDigit(this.peek(1))) {
        this.pos += 1;
      } else if ((ch === "+" || ch === "-") && exponent.includes(previous)) {
        this.pos += 1;
      } else {
        break;
      }
    }
    this.add("number", start, startLine);
  }

  private identifier(): void {
    const start = this.pos;
    const startLine = this.line;
    while (this.pos < this.src.length) {
      const cp = this.src.codePointAt(this.pos) ?? 0;
      if (!IDENTIFIER_PART.test(String.fromCodePoint(cp))) {
        break;
      }
      this.pos += cp > 0xffff ? 2 : 1;
    }
    this.add("ident", start, startLine);
  }

  private punctuator(): void {
    const start = this.pos;
    const startLine = this.line;
    const ch = this.src[this.pos] ?? "";
    const code = ch.codePointAt(0) ?? Number.NaN;
    if (code < 0x20 || code === 0x7f || code > 0x7f) {
      throw new LexError(`unexpected character U+${code.toString(16).padStart(4, "0")}`, startLine);
    }
    const operator = PUNCTUATORS.find((p) => this.src.startsWith(p, this.pos));
    this.pos += operator === undefined ? 1 : operator.length;
    this.add("punct", start, startLine);
  }
}

/** Splits Java source into tokens and comments. Never throws for bad input; see `error`. */
export function tokenizeJava(source: string): TokenizeResult {
  return new Lexer(source).run();
}

/**
 * Line of the first unicode escape (backslash, u, four hex digits, with an odd number of backslashes before
 * the u), or null. Java translates these before lexing, so one could build a comment or a string out of them;
 * the policy refuses them outright instead of translating.
 */
export function findUnicodeEscape(source: string): number | null {
  let line = 1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\n") {
      line += 1;
    } else if (ch === "\\") {
      let run = 1;
      while (source[i + run] === "\\") {
        run += 1;
      }
      if (run % 2 === 1 && source[i + run] === "u") {
        return line;
      }
      i += run - 1;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Structure: package, imports, type members
// ---------------------------------------------------------------------------------------------

export interface ImportDecl {
  readonly name: string;
  readonly isStatic: boolean;
  readonly line: number;
}

export interface Member {
  readonly kind: "method" | "field" | "type" | "init" | "other";
  /** Method name, field names, or type name. */
  readonly names: readonly string[];
  readonly annotations: readonly string[];
  readonly modifiers: readonly string[];
  /** Token index of the first annotation, modifier or head token. */
  readonly headStart: number;
  /** Token index of the last token (closing brace or semicolon). */
  readonly last: number;
  /** Token indexes of the body braces, or -1 when there is none. */
  readonly bodyOpen: number;
  readonly bodyClose: number;
  readonly typeKeyword: string | null;
  /** 0 for a top-level type, 1 for its members, and so on. */
  readonly depth: number;
}

export interface ParsedJava {
  readonly tokens: readonly JavaToken[];
  readonly comments: readonly JavaComment[];
  readonly pair: readonly number[];
  readonly packageName: string | null;
  readonly imports: readonly ImportDecl[];
  /** Index of the first token after the package and import declarations. */
  readonly bodyStart: number;
  readonly members: readonly Member[];
}

export type ParseOutcome =
  | { readonly ok: true; readonly parsed: ParsedJava }
  | { readonly ok: false; readonly message: string; readonly line: number };

class ParseError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

const OPENERS: Readonly<Record<string, string>> = { "(": ")", "{": "}", "[": "]" };
const CLOSERS = new Set([")", "}", "]"]);
const MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "final",
  "abstract",
  "synchronized",
  "native",
  "transient",
  "volatile",
  "default",
  "strictfp",
  "sealed",
]);
const TYPE_KEYWORDS = new Set(["class", "interface", "enum"]);

function matchPairs(tokens: readonly JavaToken[]): number[] {
  const pair: number[] = new Array<number>(tokens.length).fill(-1);
  const stack: number[] = [];
  tokens.forEach((token, index) => {
    if (token.kind !== "punct") {
      return;
    }
    if (token.text in OPENERS) {
      stack.push(index);
    } else if (CLOSERS.has(token.text)) {
      const open = stack.pop();
      const opener = open === undefined ? undefined : tokens[open];
      if (open === undefined || opener === undefined || OPENERS[opener.text] !== token.text) {
        throw new ParseError(`unbalanced ${JSON.stringify(token.text)}`, token.line);
      }
      pair[open] = index;
      pair[index] = open;
    }
  });
  const unclosed = stack.pop();
  if (unclosed !== undefined) {
    throw new ParseError("unclosed bracket", tokens[unclosed]?.line ?? 0);
  }
  return pair;
}

class StructureParser {
  readonly members: Member[] = [];

  constructor(
    private readonly tokens: readonly JavaToken[],
    private readonly pair: readonly number[],
  ) {}

  private text(index: number): string {
    return this.tokens[index]?.text ?? "";
  }

  private closeOf(index: number): number {
    const close = this.pair[index] ?? -1;
    if (close < 0) {
      throw new ParseError("unbalanced bracket", this.tokens[index]?.line ?? 0);
    }
    return close;
  }

  parseBody(from: number, to: number, depth: number): void {
    let index = from;
    while (index < to) {
      index = this.parseMember(index, to, depth);
    }
  }

  /** Reads annotations and modifiers from `from`. Returns the index after them. */
  private readLeading(from: number, annotations: string[], modifiers: string[]): number {
    let index = from;
    for (;;) {
      const token = this.tokens[index];
      if (token === undefined) {
        return index;
      }
      if (token.text === "@" && this.text(index + 1) !== "interface") {
        index = this.readAnnotation(index, annotations);
      } else if (token.kind === "ident" && MODIFIERS.has(token.text) && this.text(index + 1) !== "(") {
        modifiers.push(token.text);
        index += 1;
      } else {
        return index;
      }
    }
  }

  private readAnnotation(at: number, annotations: string[]): number {
    let index = at + 1;
    let name = this.text(index);
    index += 1;
    while (this.text(index) === "." && this.tokens[index + 1]?.kind === "ident") {
      name = this.text(index + 1);
      index += 2;
    }
    annotations.push(name);
    return this.text(index) === "(" ? this.closeOf(index) + 1 : index;
  }

  private parseMember(from: number, to: number, depth: number): number {
    const annotations: string[] = [];
    const modifiers: string[] = [];
    const afterLeading = this.readLeading(from, annotations, modifiers);
    if (afterLeading >= to) {
      return to;
    }
    const lead = { from, annotations, modifiers, depth };
    const first = this.text(afterLeading);
    if (first === ";") {
      return afterLeading + 1;
    }
    if (first === "{") {
      const close = this.closeOf(afterLeading);
      this.push(lead, "init", [], close, afterLeading, close, null);
      return close + 1;
    }
    if (this.isTypeStart(afterLeading)) {
      return this.parseType(afterLeading, lead, to);
    }
    return this.parseMethodOrField(afterLeading, lead, to);
  }

  private isTypeStart(index: number): boolean {
    const word = this.text(index);
    if (TYPE_KEYWORDS.has(word)) {
      return true;
    }
    if (word === "@" && this.text(index + 1) === "interface") {
      return true;
    }
    const after = this.text(index + 2);
    return word === "record" && this.tokens[index + 1]?.kind === "ident" && (after === "(" || after === "<");
  }

  private push(
    lead: { from: number; annotations: string[]; modifiers: string[]; depth: number },
    kind: Member["kind"],
    names: string[],
    last: number,
    bodyOpen: number,
    bodyClose: number,
    typeKeyword: string | null,
  ): void {
    this.members.push({
      kind,
      names,
      annotations: lead.annotations,
      modifiers: lead.modifiers,
      headStart: lead.from,
      last,
      bodyOpen,
      bodyClose,
      typeKeyword,
      depth: lead.depth,
    });
  }

  private parseType(
    at: number,
    lead: { from: number; annotations: string[]; modifiers: string[]; depth: number },
    to: number,
  ): number {
    const annotationType = this.text(at) === "@";
    const keyword = annotationType ? "@interface" : this.text(at);
    const nameIndex = at + (annotationType ? 2 : 1);
    const name = this.tokens[nameIndex]?.kind === "ident" ? this.text(nameIndex) : "";
    let open = nameIndex + 1;
    while (open < to && this.text(open) !== "{") {
      open = this.text(open) === "(" ? this.closeOf(open) + 1 : open + 1;
    }
    if (open >= to) {
      throw new ParseError(`type ${name} has no body`, this.tokens[at]?.line ?? 0);
    }
    const close = this.closeOf(open);
    this.push(lead, "type", [name], close, open, close, keyword);
    if (keyword === "class" || keyword === "interface" || keyword === "record") {
      this.parseBody(open + 1, close, lead.depth + 1);
    }
    return close + 1;
  }

  private parseMethodOrField(
    at: number,
    lead: { from: number; annotations: string[]; modifiers: string[]; depth: number },
    to: number,
  ): number {
    for (let index = at; index < to; index += 1) {
      const word = this.text(index);
      if (word === "(") {
        return this.parseMethod(index, lead, to);
      }
      if (word === "=" || word === ";" || word === ",") {
        return this.parseField(at, lead, to);
      }
      if (word === "{") {
        const close = this.closeOf(index);
        this.push(lead, "other", [], close, index, close, null);
        return close + 1;
      }
    }
    throw new ParseError("could not read a class member", this.tokens[at]?.line ?? 0);
  }

  private parseMethod(
    open: number,
    lead: { from: number; annotations: string[]; modifiers: string[]; depth: number },
    to: number,
  ): number {
    const nameToken = this.tokens[open - 1];
    if (nameToken?.kind !== "ident") {
      throw new ParseError("could not read a method name", this.tokens[open]?.line ?? 0);
    }
    let index = this.closeOf(open) + 1;
    while (index < to && this.text(index) !== "{" && this.text(index) !== ";") {
      index = this.text(index) === "(" ? this.closeOf(index) + 1 : index + 1;
    }
    if (index >= to) {
      throw new ParseError(`method ${nameToken.text} has no body or semicolon`, nameToken.line);
    }
    if (this.text(index) === ";") {
      this.push(lead, "method", [nameToken.text], index, -1, -1, null);
      return index + 1;
    }
    const close = this.closeOf(index);
    this.push(lead, "method", [nameToken.text], close, index, close, null);
    return close + 1;
  }

  /** The identifier just before a declarator's `=`, `,` or `;`, looking through array brackets as in `y[]`. */
  private declaredNameBefore(index: number): string | null {
    let previous = index - 1;
    while (this.text(previous) === "]") {
      previous = (this.pair[previous] ?? 0) - 1;
    }
    const token = this.tokens[previous];
    return token?.kind === "ident" ? token.text : null;
  }

  private parseField(
    at: number,
    lead: { from: number; annotations: string[]; modifiers: string[]; depth: number },
    to: number,
  ): number {
    const names: string[] = [];
    let angle = 0;
    let inInitializer = false;
    let index = at;
    while (index < to) {
      const word = this.text(index);
      if (word === "(" || word === "{" || word === "[") {
        index = this.closeOf(index) + 1;
        continue;
      }
      if (word === "<") {
        angle += 1;
      } else if (word === ">") {
        angle = Math.max(0, angle - 1);
      } else if (angle === 0 && (word === "=" || word === "," || word === ";")) {
        const previous = this.declaredNameBefore(index);
        if (!inInitializer && previous !== null) {
          names.push(previous);
        }
        inInitializer = word === "=";
        if (word === ";") {
          this.push(lead, "field", names, index, -1, -1, null);
          return index + 1;
        }
      }
      index += 1;
    }
    throw new ParseError("a field declaration has no semicolon", this.tokens[at]?.line ?? 0);
  }
}

function readDottedName(tokens: readonly JavaToken[], from: number): { name: string; next: number } {
  let name = "";
  let index = from;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined || token.text === ";") {
      break;
    }
    if (token.kind === "ident" || token.text === "." || token.text === "*") {
      name += token.text;
      index += 1;
    } else {
      throw new ParseError(`unexpected ${JSON.stringify(token.text)} in a package or import declaration`, token.line);
    }
  }
  if (tokens[index]?.text !== ";") {
    throw new ParseError("a package or import declaration has no semicolon", tokens[from]?.line ?? 0);
  }
  if (name === "") {
    throw new ParseError("a package or import declaration has no name", tokens[from]?.line ?? 0);
  }
  return { name, next: index + 1 };
}

function readHeader(tokens: readonly JavaToken[]): { packageName: string | null; imports: ImportDecl[]; next: number } {
  let index = 0;
  let packageName: string | null = null;
  if (tokens[0]?.text === "package") {
    const read = readDottedName(tokens, 1);
    packageName = read.name;
    index = read.next;
  }
  const imports: ImportDecl[] = [];
  while (tokens[index]?.text === "import") {
    const line = tokens[index]?.line ?? 0;
    const isStatic = tokens[index + 1]?.text === "static";
    const read = readDottedName(tokens, index + (isStatic ? 2 : 1));
    imports.push({ name: read.name, isStatic, line });
    index = read.next;
  }
  return { packageName, imports, next: index };
}

/** Tokenizes and parses the outline of a Java file. Anything unreadable is reported, never skipped. */
export function parseJava(source: string): ParseOutcome {
  const lexed = tokenizeJava(source);
  if (lexed.error !== null) {
    return { ok: false, message: lexed.error.message, line: lexed.error.line };
  }
  try {
    const pair = matchPairs(lexed.tokens);
    const header = readHeader(lexed.tokens);
    const parser = new StructureParser(lexed.tokens, pair);
    parser.parseBody(header.next, lexed.tokens.length, 0);
    return {
      ok: true,
      parsed: {
        tokens: lexed.tokens,
        comments: lexed.comments,
        pair,
        packageName: header.packageName,
        imports: header.imports,
        bodyStart: header.next,
        members: parser.members,
      },
    };
  } catch (error) {
    if (error instanceof ParseError) {
      return { ok: false, message: error.message, line: error.line };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------------------------

function finding(rule: string, message: string, line: number | null): PolicyFinding {
  return { rule, message, line };
}

function secretFinding(what: string, line: number | null): PolicyFinding {
  return finding("secret", `the file holds something shaped like ${what}; a test must never contain a key or a token`, line);
}

/** Known credential prefixes anywhere in the raw text, so even a file that cannot be parsed is checked. */
function tokenPrefixFindings(content: string): PolicyFinding[] {
  return tokenPrefixHits(content).map((hit) => secretFinding(hit.what, hit.line));
}

/** Long random-looking words inside string literals. */
function literalSecretFindings(parsed: ParsedJava): PolicyFinding[] {
  return parsed.tokens
    .filter((token) => token.kind === "string" && literalLooksSecret(token.text))
    .map((token) => secretFinding(`a long random value (over ${MIN_SECRET_LITERAL_LENGTH} characters)`, token.line));
}

interface Banned {
  readonly rule: string;
  readonly message: string;
}

function bannedTable(groups: ReadonlyArray<{ rule: string; message: string; names: readonly string[] }>): Map<string, Banned> {
  const table = new Map<string, Banned>();
  for (const group of groups) {
    for (const name of group.names) {
      table.set(name, { rule: group.rule, message: group.message });
    }
  }
  return table;
}

/** Identifiers that are refused wherever they appear as code. */
const BANNED_IDENTIFIERS = bannedTable([
  {
    rule: "assumption",
    message: "assumptions can silently skip a test",
    names: ["Assumptions", "assumeTrue", "assumeFalse", "assumingThat", "assumeThat", "TestAbortedException"],
  },
  {
    rule: "randomness",
    message: "unseeded randomness makes a test unrepeatable",
    names: ["SecureRandom", "ThreadLocalRandom", "randomUUID", "random"],
  },
  {
    rule: "time",
    message: "time dependence makes a test unrepeatable",
    names: [
      "currentTimeMillis",
      "nanoTime",
      "Instant",
      "LocalDate",
      "LocalDateTime",
      "LocalTime",
      "ZonedDateTime",
      "OffsetDateTime",
      "OffsetTime",
      "Clock",
      "Date",
      "Calendar",
      "GregorianCalendar",
      "TimeZone",
      "ZoneId",
      "Timer",
      "TimerTask",
      "TimeUnit",
      "Timeout",
      "assertTimeout",
      "assertTimeoutPreemptively",
      "Year",
      "YearMonth",
    ],
  },
  {
    rule: "locale",
    message: "locale dependence makes a test unrepeatable",
    names: [
      "getDefault",
      "setDefault",
      "formatted",
      "printf",
      "NumberFormat",
      "DecimalFormat",
      "DecimalFormatSymbols",
      "SimpleDateFormat",
      "DateFormat",
      "MessageFormat",
      "Collator",
    ],
  },
  {
    rule: "reflection",
    message: "reflection is not allowed",
    names: [
      "forName",
      "setAccessible",
      "trySetAccessible",
      "getDeclaredMethod",
      "getDeclaredMethods",
      "getDeclaredField",
      "getDeclaredFields",
      "getDeclaredConstructor",
      "getDeclaredConstructors",
      "getMethod",
      "getMethods",
      "getField",
      "getFields",
      "getConstructor",
      "getConstructors",
      "Method",
      "Field",
      "Constructor",
      "AccessibleObject",
      "MethodHandle",
      "MethodHandles",
      "Proxy",
      "newInstance",
      "ClassLoader",
      "getClassLoader",
      "ReflectionSupport",
      "ReflectionUtils",
    ],
  },
  {
    rule: "mocking",
    message: "mocking is not allowed",
    names: [
      "Mock",
      "Spy",
      "InjectMocks",
      "Captor",
      "MockedStatic",
      "MockedConstruction",
      "mock",
      "spy",
      "mockStatic",
      "mockConstruction",
    ],
  },
  {
    rule: "file-access",
    message: "file access is not allowed",
    names: [
      "File",
      "Files",
      "Path",
      "Paths",
      "FileReader",
      "FileWriter",
      "FileInputStream",
      "FileOutputStream",
      "RandomAccessFile",
      "FileChannel",
      "TempDir",
      "Scanner",
      "BufferedReader",
      "BufferedWriter",
      "getResource",
      "getResourceAsStream",
      "getResources",
    ],
  },
  {
    rule: "process",
    message: "starting processes is not allowed",
    names: ["Runtime", "Process", "ProcessBuilder", "ProcessHandle"],
  },
  {
    rule: "network",
    message: "network access is not allowed",
    names: [
      "Socket",
      "ServerSocket",
      "DatagramSocket",
      "SocketChannel",
      "InetSocketAddress",
      "URL",
      "URLConnection",
      "HttpURLConnection",
      "HttpClient",
      "HttpRequest",
    ],
  },
  {
    rule: "system-property",
    message: "system properties and the environment are not allowed",
    names: ["Properties", "getenv", "getProperty", "getProperties", "setProperty", "clearProperty"],
  },
  {
    rule: "ordering",
    message: "test ordering and parallel execution are not allowed",
    names: [
      "Order",
      "TestMethodOrder",
      "TestClassOrder",
      "MethodOrderer",
      "ClassOrderer",
      "Execution",
      "ExecutionMode",
      "ResourceLock",
      "Isolated",
    ],
  },
]);

const BANNED_PREFIXES: ReadonlyArray<readonly [string, Banned]> = [
  ["Mockito", { rule: "mocking", message: "mocking is not allowed" }],
  ["EasyMock", { rule: "mocking", message: "mocking is not allowed" }],
  ["PowerMock", { rule: "mocking", message: "mocking is not allowed" }],
];

function bannedFor(name: string): Banned | undefined {
  const exact = BANNED_IDENTIFIERS.get(name);
  if (exact !== undefined) {
    return exact;
  }
  return BANNED_PREFIXES.find(([prefix]) => name.startsWith(prefix))?.[1];
}

// ---------------------------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------------------------

function textAt(parsed: ParsedJava, index: number): string {
  return parsed.tokens[index]?.text ?? "";
}

function lineAt(parsed: ParsedJava, index: number): number {
  return parsed.tokens[index]?.line ?? 0;
}

/** Token ranges (inclusive start, exclusive end) of the top-level arguments of the call that opens at `open`. */
export function argumentRanges(parsed: ParsedJava, open: number): Array<readonly [number, number]> {
  const close = parsed.pair[open] ?? -1;
  if (close < 0 || close === open + 1) {
    return [];
  }
  const ranges: Array<readonly [number, number]> = [];
  let start = open + 1;
  let index = open + 1;
  while (index < close) {
    const word = textAt(parsed, index);
    if (word === "(" || word === "{" || word === "[") {
      index = (parsed.pair[index] ?? index) + 1;
      continue;
    }
    if (word === ",") {
      ranges.push([start, index]);
      start = index + 1;
    }
    index += 1;
  }
  ranges.push([start, close]);
  return ranges;
}

// ---------------------------------------------------------------------------------------------
// Identifier rules
// ---------------------------------------------------------------------------------------------

const SYSTEM_ALLOWED = new Set(["out", "err", "arraycopy"]);
const SYSTEM_PROPERTY_MEMBERS = new Set([
  "getProperty",
  "getProperties",
  "setProperty",
  "clearProperty",
  "getenv",
  "lineSeparator",
]);

type SpecialRule = (parsed: ParsedJava, index: number) => PolicyFinding | null;

function systemRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const line = lineAt(parsed, index);
  const member = textAt(parsed, index + 1) === "." ? textAt(parsed, index + 2) : "";
  if (SYSTEM_ALLOWED.has(member)) {
    return null;
  }
  if (member === "exit") {
    return finding("system-exit", "System.exit is not allowed", line);
  }
  if (SYSTEM_PROPERTY_MEMBERS.has(member)) {
    return finding("system-property", `System.${member} reads the machine, which is not allowed`, line);
  }
  if (member === "currentTimeMillis" || member === "nanoTime") {
    return finding("time", `System.${member} makes a test time dependent`, line);
  }
  const what = member === "" ? "System used without a member" : `System.${member} is not allowed`;
  return finding("system-access", what, line);
}

function threadRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const sleeping = textAt(parsed, index + 1) === "." && textAt(parsed, index + 2) === "sleep";
  return sleeping
    ? finding("thread-sleep", "Thread.sleep is not allowed", lineAt(parsed, index))
    : finding("thread", "threads are not allowed", lineAt(parsed, index));
}

function sleepRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  if (textAt(parsed, index + 1) !== "(") {
    return null;
  }
  const viaThread = textAt(parsed, index - 1) === "." && textAt(parsed, index - 2) === "Thread";
  return viaThread ? null : finding("thread-sleep", "sleep is not allowed", lineAt(parsed, index));
}

function seededRandomRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const next = textAt(parsed, index + 1);
  const emptyCall = next === "(" && textAt(parsed, index + 2) === ")";
  if (emptyCall || next === "::") {
    return finding("randomness", "a random generator needs an explicit seed", lineAt(parsed, index));
  }
  return null;
}

function shuffleRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  if (textAt(parsed, index + 1) === "(" && argumentRanges(parsed, index + 1).length === 1) {
    return finding("randomness", "shuffle needs an explicit seeded Random", lineAt(parsed, index));
  }
  return null;
}

function exitRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const viaSystem = textAt(parsed, index - 1) === "." && textAt(parsed, index - 2) === "System";
  if (textAt(parsed, index + 1) !== "(" || viaSystem) {
    return null;
  }
  return finding("system-exit", "exit and halt are not allowed", lineAt(parsed, index));
}

function caseRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  if (textAt(parsed, index + 1) === "(" && textAt(parsed, index + 2) === ")") {
    return finding("locale", `${textAt(parsed, index)}() without a Locale depends on the default locale`, lineAt(parsed, index));
  }
  return null;
}

function formatRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const onString = textAt(parsed, index - 1) === "." && textAt(parsed, index - 2) === "String";
  if (onString && textAt(parsed, index + 2) !== "Locale") {
    return finding("locale", "String.format needs an explicit Locale", lineAt(parsed, index));
  }
  return null;
}

/** An identity hash code differs from run to run, and so does the order of a hash-based collection built on it. */
function identityHashRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  return finding("identity-hash", "identityHashCode differs from run to run", lineAt(parsed, index));
}

/** Index of the `(` that opens the parenthesised group closing at `close`, or -1. */
function groupOpening(parsed: ParsedJava, close: number): number {
  const open = textAt(parsed, close) === ")" ? (parsed.pair[close] ?? -1) : -1;
  return open >= 0 && open < close ? open : -1;
}

/** `new Object().hashCode()` and `((Object) x).hashCode()`: the receiver is a plain Object, so the hash is its identity. */
function receiverIsPlainObject(parsed: ParsedJava, receiverEnd: number): boolean {
  const open = groupOpening(parsed, receiverEnd);
  if (open < 0) {
    return false;
  }
  const constructed = textAt(parsed, open - 1) === "Object" && textAt(parsed, open - 2) === "new";
  const cast = textAt(parsed, open + 1) === "(" && textAt(parsed, open + 2) === "Object" && textAt(parsed, open + 3) === ")";
  return constructed || cast;
}

function hashCodeRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const call = textAt(parsed, index - 1) === "." && textAt(parsed, index + 1) === "(";
  if (call && receiverIsPlainObject(parsed, index - 2)) {
    return finding("identity-hash", "Object.hashCode is the identity hash, which differs from run to run", lineAt(parsed, index));
  }
  return null;
}

const PARALLEL_MESSAGE = "parallel streams make the order and the threads of a test unrepeatable";

function parallelStreamRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  return finding("parallel", PARALLEL_MESSAGE, lineAt(parsed, index));
}

/** `stream.parallel()`; a plain variable that happens to be called parallel is left alone. */
function parallelCallRule(parsed: ParsedJava, index: number): PolicyFinding | null {
  const call = textAt(parsed, index - 1) === "." && textAt(parsed, index + 1) === "(";
  return call ? finding("parallel", PARALLEL_MESSAGE, lineAt(parsed, index)) : null;
}

const SPECIAL_RULES: ReadonlyMap<string, SpecialRule> = new Map<string, SpecialRule>([
  ["identityHashCode", identityHashRule],
  ["hashCode", hashCodeRule],
  ["parallelStream", parallelStreamRule],
  ["parallel", parallelCallRule],
  ["System", systemRule],
  ["Thread", threadRule],
  ["sleep", sleepRule],
  ["Random", seededRandomRule],
  ["SplittableRandom", seededRandomRule],
  ["shuffle", shuffleRule],
  ["exit", exitRule],
  ["halt", exitRule],
  ["toLowerCase", caseRule],
  ["toUpperCase", caseRule],
  ["format", formatRule],
]);

/**
 * True when the identifier at `index` is the name of an annotation, written simply (`@Disabled`) or in full
 * (`@org.junit.jupiter.api.condition.EnabledOnOs`): the dotted name is followed back to the `@` that opens it.
 */
function isAnnotationName(parsed: ParsedJava, index: number): boolean {
  let start = index;
  while (textAt(parsed, start - 1) === "." && parsed.tokens[start - 2]?.kind === "ident") {
    start -= 2;
  }
  return textAt(parsed, start - 1) === "@";
}

function identifierFindings(parsed: ParsedJava, index: number): PolicyFinding[] {
  const token = parsed.tokens[index];
  if (token?.kind !== "ident") {
    return [];
  }
  const out: PolicyFinding[] = [];
  const banned = bannedFor(token.text);
  if (banned !== undefined) {
    out.push(finding(banned.rule, `${banned.message}: ${token.text}`, token.line));
  }
  if (isAnnotationName(parsed, index) && /^(Disabled|Enabled)/.test(token.text)) {
    out.push(finding("disabled", `@${token.text} can skip a test`, token.line));
  }
  const special = SPECIAL_RULES.get(token.text)?.(parsed, index);
  if (special !== null && special !== undefined) {
    out.push(special);
  }
  return out;
}

function bannedIdentifierFindings(parsed: ParsedJava): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  for (let index = parsed.bodyStart; index < parsed.tokens.length; index += 1) {
    out.push(...identifierFindings(parsed, index));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Imports and qualified names
// ---------------------------------------------------------------------------------------------

function isUpperStart(segment: string): boolean {
  const first = segment.charAt(0);
  return first !== "" && first === first.toUpperCase() && first !== first.toLowerCase();
}

/** The package part of a dotted name: the segments before the first one that starts with a capital or is `*`. */
export function packageOfName(name: string): string {
  const segments = name.split(".");
  const end = segments.findIndex((segment) => segment === "*" || isUpperStart(segment));
  return (end === -1 ? segments : segments.slice(0, end)).join(".");
}

function withinPackage(pkg: string, root: string): boolean {
  return pkg === root || pkg.startsWith(`${root}.`);
}

/** Exactly java.util, java.math and java.util.stream, and everything below org.junit.jupiter and the validator. */
export function packageAllowed(pkg: string): boolean {
  return (
    pkg === "java.util" ||
    pkg === "java.math" ||
    pkg === "java.util.stream" ||
    withinPackage(pkg, "org.junit.jupiter") ||
    withinPackage(pkg, "org.apache.commons.validator")
  );
}

const ALLOWED_IMPORTS_TEXT = "java.util, java.math, java.util.stream, org.junit.jupiter and org.apache.commons.validator";

function importFindings(parsed: ParsedJava): PolicyFinding[] {
  return parsed.imports
    .filter((imp) => !packageAllowed(packageOfName(imp.name)))
    .map((imp) => finding("import", `import ${imp.name} is outside ${ALLOWED_IMPORTS_TEXT}`, imp.line));
}

const QUALIFIED_ROOTS = new Set(["java", "javax", "jdk", "sun", "com", "org", "net", "io", "jakarta", "junit"]);

/** A name written out in full in the code, such as java.io.File, must lie in an allowed package too. */
function qualifiedNameFindings(parsed: ParsedJava): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  const { tokens } = parsed;
  let index = parsed.bodyStart;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token?.kind !== "ident" || !QUALIFIED_ROOTS.has(token.text) || textAt(parsed, index - 1) === ".") {
      index += 1;
      continue;
    }
    let name = token.text;
    let cursor = index + 1;
    while (textAt(parsed, cursor) === "." && tokens[cursor + 1]?.kind === "ident") {
      name += `.${textAt(parsed, cursor + 1)}`;
      cursor += 2;
    }
    if (name !== token.text && !packageAllowed(packageOfName(name))) {
      out.push(finding("qualified-name", `${name} is outside ${ALLOWED_IMPORTS_TEXT}`, token.line));
    }
    index = cursor;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Static state
// ---------------------------------------------------------------------------------------------

/**
 * The rule for static state is a whitelist, not a list of ways to modify a field: a static field must be final AND of a
 * kind that cannot change (a primitive, a String, a boxed primitive or an enum declared in the file, never an array).
 * Collections, builders, arrays and any other object are refused outright, so no aliasing (`var s = FIELD`), helper
 * (`Collections.addAll(FIELD, ...)`, `SB.setCharAt`) or call this checker has not heard of can carry state from one
 * test to the next.
 */
const IMMUTABLE_STATIC_TYPES: ReadonlySet<string> = new Set([
  "boolean",
  "byte",
  "short",
  "int",
  "long",
  "char",
  "float",
  "double",
  "String",
  "Boolean",
  "Byte",
  "Short",
  "Integer",
  "Long",
  "Character",
  "Float",
  "Double",
]);

const IMMUTABLE_STATIC_TEXT = "a primitive, a String, a boxed primitive or an enum of this file";

/** Index of the first token after the annotations and modifiers that start a member. */
function afterLeading(parsed: ParsedJava, from: number): number {
  let index = from;
  for (;;) {
    if (textAt(parsed, index) === "@" && textAt(parsed, index + 1) !== "interface") {
      index += 2;
      while (textAt(parsed, index) === "." && parsed.tokens[index + 1]?.kind === "ident") {
        index += 2;
      }
      index = textAt(parsed, index) === "(" ? (parsed.pair[index] ?? index) + 1 : index;
    } else if (MODIFIERS.has(textAt(parsed, index)) && textAt(parsed, index + 1) !== "(") {
      index += 1;
    } else {
      return index;
    }
  }
}

/** Index of the `=`, `,` or `;` that ends a declarator, looking through brackets and braces. */
function declaratorEnd(parsed: ParsedJava, from: number, last: number): number {
  let index = from;
  while (index < last) {
    const word = textAt(parsed, index);
    if (word === "=" || word === ",") {
      return index;
    }
    index = word === "(" || word === "{" || word === "[" ? (parsed.pair[index] ?? index) + 1 : index + 1;
  }
  return last;
}

/** True when some declarator of the field puts array brackets after its name (`int x[]`) before its initializer. */
function hasArrayDeclarator(parsed: ParsedJava, from: number, last: number): boolean {
  let index = from;
  let inInitializer = false;
  while (index < last) {
    const word = textAt(parsed, index);
    if (word === "[" && !inInitializer) {
      return true;
    }
    if (word === "=") {
      inInitializer = true;
    } else if (word === ",") {
      inInitializer = false;
    }
    index = word === "(" || word === "{" || word === "[" ? (parsed.pair[index] ?? index) + 1 : index + 1;
  }
  return false;
}

/** The declared type of a field as text (`int`, `String`, `List<String>`, `int[]`), or "" when it cannot be read. */
function fieldTypeText(parsed: ParsedJava, field: Member): { type: string; arrayDeclarator: boolean } {
  const start = afterLeading(parsed, field.headStart);
  const end = declaratorEnd(parsed, start, field.last);
  let nameAt = end - 1;
  while (textAt(parsed, nameAt) === "]") {
    nameAt = (parsed.pair[nameAt] ?? nameAt) - 1;
  }
  const type = parsed.tokens
    .slice(start, Math.max(start, nameAt))
    .map((token) => token.text)
    .join("");
  return { type, arrayDeclarator: hasArrayDeclarator(parsed, nameAt + 1, field.last) };
}

function declaredEnums(parsed: ParsedJava): Set<string> {
  return new Set(parsed.members.filter((m) => m.kind === "type" && m.typeKeyword === "enum").flatMap((m) => m.names));
}

/** Whether a field member sits directly in an interface, where every field is implicitly static and final. */
function inInterface(parsed: ParsedJava, field: Member): boolean {
  const index = parsed.members.indexOf(field);
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = parsed.members[i];
    if (candidate?.kind === "type" && candidate.depth === field.depth - 1) {
      return candidate.typeKeyword === "interface" || candidate.typeKeyword === "@interface";
    }
  }
  return false;
}

function staticFieldFindings(parsed: ParsedJava, field: Member, enums: ReadonlySet<string>): PolicyFinding[] {
  const line = lineAt(parsed, field.headStart);
  const names = field.names.join(", ");
  const implicit = inInterface(parsed, field);
  if (!field.modifiers.includes("static") && !implicit) {
    return [];
  }
  if (!field.modifiers.includes("final") && !implicit) {
    return [finding("static-state", `static field ${names} is not final`, line)];
  }
  const { type, arrayDeclarator } = fieldTypeText(parsed, field);
  if (arrayDeclarator || !(IMMUTABLE_STATIC_TYPES.has(type) || enums.has(type))) {
    const shown = arrayDeclarator ? `${type}[]` : type;
    return [finding("static-state", `static field ${names} has the type ${shown}; a static field may only hold ${IMMUTABLE_STATIC_TEXT}, because anything else keeps its state from one test to the next`, line)];
  }
  return [];
}

function staticStateFindings(parsed: ParsedJava): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  const enums = declaredEnums(parsed);
  for (const member of parsed.members) {
    if (member.kind === "init" && member.modifiers.includes("static")) {
      out.push(finding("static-state", "static initializer blocks are not allowed", lineAt(parsed, member.headStart)));
    } else if (member.kind === "field") {
      out.push(...staticFieldFindings(parsed, member, enums));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Test methods and assertions
// ---------------------------------------------------------------------------------------------

const TEST_ANNOTATIONS = new Set(["Test", "ParameterizedTest", "RepeatedTest"]);
const UNSUPPORTED_TEST_ANNOTATIONS = new Set(["TestFactory", "TestTemplate"]);
const PARAMETERIZED_ANNOTATIONS = new Set(["ParameterizedTest", "RepeatedTest"]);

/** JUnit 5 Assertions methods that check something. `fail` is deliberately not one of them. */
export const ASSERTION_NAMES: ReadonlySet<string> = new Set([
  "assertEquals",
  "assertNotEquals",
  "assertTrue",
  "assertFalse",
  "assertNull",
  "assertNotNull",
  "assertSame",
  "assertNotSame",
  "assertArrayEquals",
  "assertIterableEquals",
  "assertLinesMatch",
  "assertThrows",
  "assertThrowsExactly",
  "assertDoesNotThrow",
  "assertInstanceOf",
  "assertAll",
]);

interface CallSite {
  /** Token index where the call begins, including an `Assertions.` qualifier. */
  readonly start: number;
  readonly name: number;
  readonly open: number;
  readonly close: number;
}

function assertionStart(parsed: ParsedJava, index: number, shadowed: ReadonlySet<string>): number | null {
  if (textAt(parsed, index - 1) === ".") {
    return textAt(parsed, index - 2) === "Assertions" ? index - 2 : null;
  }
  return shadowed.has(textAt(parsed, index)) ? null : index;
}

/** JUnit assertion calls within the token range. A method of the class with the same name hides the JUnit one. */
function findAssertionCalls(parsed: ParsedJava, from: number, to: number, shadowed: ReadonlySet<string>): CallSite[] {
  const calls: CallSite[] = [];
  for (let index = from; index < to; index += 1) {
    const token = parsed.tokens[index];
    if (token?.kind !== "ident" || !ASSERTION_NAMES.has(token.text) || textAt(parsed, index + 1) !== "(") {
      continue;
    }
    const start = assertionStart(parsed, index, shadowed);
    const close = parsed.pair[index + 1] ?? -1;
    if (start !== null && close > index) {
      calls.push({ start, name: index, open: index + 1, close });
    }
  }
  return calls;
}

function countHelperCalls(parsed: ParsedJava, from: number, to: number, helpers: ReadonlySet<string>): number {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    const token = parsed.tokens[index];
    if (token?.kind !== "ident" || !helpers.has(token.text) || textAt(parsed, index + 1) !== "(") {
      continue;
    }
    const previous = textAt(parsed, index - 1);
    if (previous !== "." || textAt(parsed, index - 2) === "this") {
      count += 1;
    }
  }
  return count;
}

function methodNameSet(parsed: ParsedJava): Set<string> {
  const names = new Set<string>();
  for (const member of parsed.members) {
    if (member.kind === "method") {
      names.add(member.names[0] ?? "");
    }
  }
  return names;
}

function isTestMember(member: Member): boolean {
  return member.kind === "method" && member.annotations.some((a) => TEST_ANNOTATIONS.has(a));
}

/** Names of helper methods whose bodies, directly or through other helpers, make a JUnit assertion. */
function assertionHelpers(parsed: ParsedJava, shadowed: ReadonlySet<string>): Set<string> {
  const candidates = parsed.members.filter((m) => m.kind === "method" && m.bodyOpen >= 0 && !isTestMember(m));
  const bearing = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const member of candidates) {
      const name = member.names[0] ?? "";
      if (bearing.has(name)) {
        continue;
      }
      const from = member.bodyOpen + 1;
      const found =
        findAssertionCalls(parsed, from, member.bodyClose, shadowed).length > 0 ||
        countHelperCalls(parsed, from, member.bodyClose, bearing) > 0;
      if (found) {
        bearing.add(name);
        changed = true;
      }
    }
  }
  return bearing;
}

export interface ExtractedAssertion {
  readonly assertionId: string;
  readonly line: number;
  readonly code: string;
}

/**
 * Every JUnit assertion call in the file, in source order, including those inside loops, lambdas, helper
 * methods and parameterized tests. An `assertAll` that wraps other assertions is left out; its inner ones count.
 */
export function extractAssertions(content: string): ExtractedAssertion[] {
  const outcome = parseJava(content);
  if (!outcome.ok) {
    return [];
  }
  const { parsed } = outcome;
  const calls = findAssertionCalls(parsed, parsed.bodyStart, parsed.tokens.length, methodNameSet(parsed));
  const kept = calls.filter(
    (call) =>
      textAt(parsed, call.name) !== "assertAll" || !calls.some((other) => other.start > call.open && other.start < call.close),
  );
  return kept.map((call, i) => {
    const first = parsed.tokens[call.start];
    const last = parsed.tokens[call.close];
    return {
      assertionId: `A${i + 1}`,
      line: first?.line ?? 0,
      code: content.slice(first?.start ?? 0, last?.end ?? 0),
    };
  });
}

export interface TestMethodInfo {
  readonly name: string;
  readonly parameterized: boolean;
  readonly line: number;
  /** Source text from the first annotation or modifier through the closing brace. */
  readonly text: string;
  readonly assertionCount: number;
}

function describeTestMethods(parsed: ParsedJava, content: string): TestMethodInfo[] {
  const shadowed = methodNameSet(parsed);
  const helpers = assertionHelpers(parsed, shadowed);
  return parsed.members.filter(isTestMember).map((member) => {
    const from = member.bodyOpen + 1;
    const to = member.bodyClose;
    const first = parsed.tokens[member.headStart];
    const last = parsed.tokens[member.last];
    return {
      name: member.names[0] ?? "",
      parameterized: member.annotations.some((a) => PARAMETERIZED_ANNOTATIONS.has(a)),
      line: first?.line ?? 0,
      text: content.slice(first?.start ?? 0, last?.end ?? 0),
      assertionCount:
        member.bodyOpen < 0
          ? 0
          : findAssertionCalls(parsed, from, to, shadowed).length + countHelperCalls(parsed, from, to, helpers),
    };
  });
}

/** Test methods of a Java file, or null when the file cannot be read. */
export function listTestMethods(content: string): TestMethodInfo[] | null {
  const outcome = parseJava(content);
  return outcome.ok ? describeTestMethods(outcome.parsed, content) : null;
}

function isSingleToken(parsed: ParsedJava, range: readonly [number, number], text: string): boolean {
  return range[1] - range[0] === 1 && textAt(parsed, range[0]) === text;
}

function isTrivial(parsed: ParsedJava, call: CallSite): boolean {
  const name = textAt(parsed, call.name);
  const args = argumentRanges(parsed, call.open);
  const [first, second] = args;
  if (first === undefined) {
    return false;
  }
  if (name === "assertTrue") {
    return isSingleToken(parsed, first, "true");
  }
  if (name === "assertFalse") {
    return isSingleToken(parsed, first, "false");
  }
  if ((name === "assertEquals" || name === "assertSame") && second !== undefined) {
    const same = first[1] - first[0] === 1 && second[1] - second[0] === 1;
    return same && textAt(parsed, first[0]) === textAt(parsed, second[0]) && parsed.tokens[first[0]]?.kind !== "ident";
  }
  return false;
}

function trivialAssertionFindings(parsed: ParsedJava): PolicyFinding[] {
  const calls = findAssertionCalls(parsed, parsed.bodyStart, parsed.tokens.length, methodNameSet(parsed));
  return calls
    .filter((call) => isTrivial(parsed, call))
    .map((call) => finding("trivial-assertion", "an assertion that cannot fail checks nothing", lineAt(parsed, call.name)));
}

// ---------------------------------------------------------------------------------------------
// File-level checks
// ---------------------------------------------------------------------------------------------

export const CANONICAL_LICENSE_HEADER = [
  "/*",
  " * Licensed to the Apache Software Foundation (ASF) under one or more",
  " * contributor license agreements.  See the NOTICE file distributed with",
  " * this work for additional information regarding copyright ownership.",
  " * The ASF licenses this file to You under the Apache License, Version 2.0",
  ' * (the "License"); you may not use this file except in compliance with',
  " * the License.  You may obtain a copy of the License at",
  " *",
  " *      http://www.apache.org/licenses/LICENSE-2.0",
  " *",
  " * Unless required by applicable law or agreed to in writing, software",
  ' * distributed under the License is distributed on an "AS IS" BASIS,',
  " * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.",
  " * See the License for the specific language governing permissions and",
  " * limitations under the License.",
  " */",
].join("\n");

const MAX_CONTENT_LENGTH = 400_000;

/** Where the candidate lives and what it is called, derived from `src/test/java/<package>/<Class>GraveyardTest.java`. */
interface PathInfo {
  readonly packageName: string;
  readonly packagePath: string;
  /** The class under test's simple name, without "GraveyardTest". */
  readonly subject: string;
}

const TEST_ROOT = "src/test/java/";
const TEST_SUFFIX = "GraveyardTest.java";

export function parseTestPath(path: string): PathInfo | null {
  if (!path.startsWith(TEST_ROOT) || !path.endsWith(TEST_SUFFIX)) {
    return null;
  }
  const segments = path.slice(TEST_ROOT.length).split("/");
  const file = segments.pop() ?? "";
  const subject = file.slice(0, file.length - TEST_SUFFIX.length);
  const packageOk = segments.length > 0 && segments.every((s) => /^[a-z_][a-z0-9_]*$/.test(s));
  if (!packageOk || !/^[A-Z]\w*$/.test(subject)) {
    return null;
  }
  return { packageName: segments.join("."), packagePath: segments.join("/"), subject };
}

/** The fully qualified name of the candidate's test class, or null when its path is not acceptable. */
export function testClassFqn(testPath: string): string | null {
  const info = parseTestPath(testPath);
  return info === null ? null : `${info.packageName}.${info.subject}GraveyardTest`;
}

function metadataFindings(candidate: Candidate, info: PathInfo | null): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  if (info === null) {
    out.push(
      finding(
        "path",
        `the test must be exactly one file src/test/java/<package>/<Class>GraveyardTest.java, got ${JSON.stringify(candidate.testPath)}`,
        null,
      ),
    );
    return out;
  }
  if (candidate.testClassName !== `${info.subject}GraveyardTest`) {
    out.push(finding("class-name", `testClassName ${JSON.stringify(candidate.testClassName)} does not match the path`, null));
  }
  const dot = candidate.className.lastIndexOf(".");
  const subjectOfClass = candidate.className.slice(dot + 1).split("$")[0];
  if (dot < 0 || candidate.className.slice(0, dot) !== info.packageName || subjectOfClass !== info.subject) {
    out.push(finding("package", "the test's package and class name must match the class under test", null));
  }
  if (createHash("sha256").update(candidate.content, "utf8").digest("hex") !== candidate.contentSha256) {
    out.push(finding("content-hash", "contentSha256 does not match the content", null));
  }
  if (!/^[0-9a-f]{40}$/.test(candidate.baseCommit)) {
    out.push(finding("base-commit", "baseCommit must be a full 40-character lowercase hex SHA", null));
  }
  if (!Number.isInteger(candidate.round) || candidate.round < 1 || candidate.round > 3) {
    out.push(finding("round", "round must be 1, 2 or 3", null));
  }
  if (candidate.content.length === 0 || candidate.content.length > MAX_CONTENT_LENGTH) {
    out.push(finding("size", `the test file must hold between 1 and ${MAX_CONTENT_LENGTH} characters`, null));
  }
  return out;
}

function normalizeNewlines(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function leadingBlockComment(text: string): string | null {
  if (!text.startsWith("/*")) {
    return null;
  }
  const end = text.indexOf("*/");
  return end === -1 ? null : text.slice(0, end + 2);
}

/** The header of the sibling test `<Class>Test.java` when it is an Apache header; otherwise the standard one. */
function expectedLicenseHeader(base: BaseTreeView, info: PathInfo): string {
  const sibling = base.read(`${TEST_ROOT}${info.packagePath}/${info.subject}Test.java`);
  const header = sibling === null ? null : leadingBlockComment(normalizeNewlines(sibling));
  return header?.includes("Licensed to the Apache Software Foundation") ? header : CANONICAL_LICENSE_HEADER;
}

function licenseFindings(content: string, base: BaseTreeView, info: PathInfo): PolicyFinding[] {
  const header = expectedLicenseHeader(base, info);
  if (!normalizeNewlines(content).startsWith(`${header}\n`)) {
    return [finding("license-header", "the file must start with the Apache license header used by the sibling tests", 1)];
  }
  return [];
}

function structureFindings(parsed: ParsedJava, info: PathInfo): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  if (parsed.packageName !== info.packageName) {
    out.push(finding("package", `the package declaration must be ${info.packageName}`, 1));
  }
  const types = parsed.members.filter((m) => m.depth === 0);
  const expected = `${info.subject}GraveyardTest`;
  const [only] = types;
  const ok = types.length === 1 && only?.kind === "type" && only.typeKeyword === "class" && only.names[0] === expected;
  if (!ok) {
    out.push(finding("top-level-type", `the file must declare exactly one top-level class named ${expected}`, null));
  }
  return out;
}

/** The verifier runs each new method by name (`-Dtest=Class#method`), so the name must be plain. */
const TEST_METHOD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function testFindings(parsed: ParsedJava, methods: readonly TestMethodInfo[]): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  for (const member of parsed.members) {
    if (member.kind === "method" && member.annotations.some((a) => UNSUPPORTED_TEST_ANNOTATIONS.has(a))) {
      out.push(finding("test-kind", "only @Test, @ParameterizedTest and @RepeatedTest methods are accepted", lineAt(parsed, member.headStart)));
    }
  }
  if (methods.length === 0) {
    out.push(finding("no-test", "the file has no @Test method", null));
  }
  for (const method of methods) {
    if (method.assertionCount === 0) {
      out.push(finding("no-assertion", `test method ${method.name} has no assertion`, method.line));
    }
    if (!TEST_METHOD_NAME.test(method.name)) {
      out.push(finding("test-method-name", `test method ${JSON.stringify(method.name)} must be named with ASCII letters, digits and underscores only`, method.line));
    }
  }
  return out;
}

/** A view of the base commit's files. */
export interface BaseTreeView {
  /** Text of the file at the base commit, or null when there is no such file. */
  readonly read: (path: string) => string | null;
}

function previousFindings(
  previous: string,
  methods: readonly TestMethodInfo[],
): { findings: PolicyFinding[]; newMethods: TestMethodInfo[] } {
  const earlier = listTestMethods(previous);
  if (earlier === null) {
    return {
      findings: [finding("previous-content", "the previously accepted file cannot be read as Java", null)],
      newMethods: [],
    };
  }
  const findings: PolicyFinding[] = [];
  const texts = new Set(methods.map((m) => m.text));
  for (const method of earlier) {
    if (!texts.has(method.text)) {
      const kept = methods.some((m) => m.name === method.name);
      const why = kept ? "was changed" : "is missing";
      findings.push(finding("previous-test", `previously accepted test ${method.name} ${why}; it must stay byte for byte`, null));
    }
  }
  const earlierNames = new Set(earlier.map((m) => m.name));
  return { findings, newMethods: methods.filter((m) => !earlierNames.has(m.name)) };
}

export interface PolicyReport {
  readonly findings: readonly PolicyFinding[];
  /** Fully qualified name of the test class, or null when the path was refused. */
  readonly testClass: string | null;
  readonly testMethods: readonly TestMethodInfo[];
  /** Test methods that were not in the previously accepted file. */
  readonly newTestMethods: readonly TestMethodInfo[];
}

function rejected(findings: PolicyFinding[], testClass: string | null): PolicyReport {
  return { findings, testClass, testMethods: [], newTestMethods: [] };
}

function codeFindings(parsed: ParsedJava): PolicyFinding[] {
  return [
    ...importFindings(parsed),
    ...qualifiedNameFindings(parsed),
    ...bannedIdentifierFindings(parsed),
    ...literalSecretFindings(parsed),
    ...staticStateFindings(parsed),
    ...trivialAssertionFindings(parsed),
  ];
}

function uniqueFindings(findings: readonly PolicyFinding[]): PolicyFinding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = JSON.stringify([f.rule, f.message, f.line]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * Checks a candidate against the base tree. Returns every finding; an empty list means the file is acceptable.
 * The candidate is `previousContent` plus new test methods: earlier accepted methods stay byte for byte.
 */
export function checkCandidate(candidate: Candidate, base: BaseTreeView): PolicyReport {
  const info = parseTestPath(candidate.testPath);
  const metadata = [...metadataFindings(candidate, info), ...tokenPrefixFindings(candidate.content)];
  if (info === null) {
    return rejected(metadata, null);
  }
  const testClass = `${info.packageName}.${info.subject}GraveyardTest`;
  const escapeLine = findUnicodeEscape(candidate.content);
  if (escapeLine !== null) {
    const message = "unicode escapes (backslash-u) are not allowed because they can hide code";
    return rejected([...metadata, finding("unicode-escape", message, escapeLine)], testClass);
  }
  const outcome = parseJava(candidate.content);
  if (!outcome.ok) {
    return rejected([...metadata, finding("syntax", `the file cannot be read as Java: ${outcome.message}`, outcome.line)], testClass);
  }
  const { parsed } = outcome;
  const methods = describeTestMethods(parsed, candidate.content);
  const findings = [
    ...metadata,
    ...licenseFindings(candidate.content, base, info),
    ...structureFindings(parsed, info),
    ...codeFindings(parsed),
    ...testFindings(parsed, methods),
  ];
  const baseFile = base.read(candidate.testPath);
  const previous = candidate.previousContent ?? baseFile;
  if (candidate.previousContent !== null && baseFile !== null && candidate.previousContent !== baseFile) {
    findings.push(finding("previous-content", "previousContent differs from the file in the base tree", null));
  }
  let newMethods = methods;
  if (previous !== null) {
    const checked = previousFindings(previous, methods);
    findings.push(...checked.findings);
    newMethods = checked.newMethods;
  }
  if (previous !== null && newMethods.length === 0) {
    findings.push(finding("no-new-test", "the file adds no new test method", null));
  }
  return { findings: uniqueFindings(findings), testClass, testMethods: methods, newTestMethods: newMethods };
}
