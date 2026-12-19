/**
 * Derives a public copy of an archived evidence file without touching the original.
 *
 *   csp-hash      an archived Gazette page whose only <style> element is unchanged: the token 'unsafe-inline' of its
 *                 Content-Security-Policy is replaced by the sha256 hash of that stylesheet, one provenance comment is
 *                 inserted after the CSP meta and one unstyled banner after <body>.
 *   redact-email  a text file such as a git diff: every e-mail address becomes <redacted-email> and "# " provenance lines
 *                 are prepended (git apply ignores lines before the first `diff --git`).
 *
 * Every difference from the original is a whole inserted line or a replaced span, and is listed in a record file written
 * after the derivative. Before the record is written the derivative is read back and the differences are undone in memory:
 * the result must equal the original bytes, otherwise both outputs are removed and the derivation fails. The derivative never
 * contains its own hash. The input is only read; an existing output or record file is never overwritten.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { escapeHtml } from "../../src/gazette/render-html.js";

export const DERIVE_TOOL = "scripts/derive-public-evidence.ts";
export const DERIVE_KINDS = ["csp-hash", "redact-email"] as const;
export type DeriveKind = (typeof DERIVE_KINDS)[number];

export const REDACTED_EMAIL = "<redacted-email>";
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const UNSAFE_INLINE = "'unsafe-inline'";
const CSP_META = /^\s*<meta\b[^>]*\bhttp-equiv="Content-Security-Policy"[^>]*>\s*$/i;

export class DeriveError extends Error {
  override readonly name = "DeriveError";
}

/** A whole line added to the original. Line numbers start at 1. */
export interface InsertedLine {
  readonly type: "inserted-line";
  /** The line of the original after which it sits (0: before the first line). */
  readonly afterOriginalLine: number;
  /** Its own line number in the derivative. */
  readonly derivativeLine: number;
  readonly text: string;
}

/** A span of one line replaced by other text; `column` is the 0-based UTF-16 offset in the derivative's line. */
export interface ReplacedSpan {
  readonly type: "replaced-span";
  readonly originalLine: number;
  readonly derivativeLine: number;
  readonly column: number;
  readonly before: string;
  readonly after: string;
}

export type Difference = InsertedLine | ReplacedSpan;

/** A replaced span as written to the record; an e-mail address is kept only as its hash, so the record does not repeat it. */
export type RecordedDifference = InsertedLine | ReplacedSpan | (Omit<ReplacedSpan, "before"> & { readonly beforeSha256: string; readonly beforeUtf8Bytes: number });

export interface DeriveRecord {
  readonly kind: DeriveKind;
  readonly originalLabel: string;
  readonly originalSha256: string;
  readonly originalBytes: number;
  readonly derivativeSha256: string;
  readonly derivativeBytes: number;
  readonly derivedAt: string;
  readonly tool: string;
  readonly differences: readonly RecordedDifference[];
  readonly reversibleToOriginal: true;
}

export interface DeriveOptions {
  readonly kind: DeriveKind;
  readonly inPath: string;
  readonly outPath: string;
  readonly recordPath: string;
  readonly originalLabel: string;
  readonly now?: () => Date;
  /** How the derivative is written; replaceable so a test can corrupt it. The default refuses to overwrite. */
  readonly writeDerivative?: (path: string, bytes: Buffer) => void;
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function lineEnding(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

interface Built {
  readonly lines: string[];
  readonly differences: Difference[];
}

/** Builds the derivative's lines; `insertions` and `replacements` are expressed against the original's lines. */
class LineEditor {
  readonly out: string[] = [];
  readonly differences: Difference[] = [];

  /** Adds an original line unchanged. */
  keep(line: string): void {
    this.out.push(line);
  }

  /** Adds a line of the original with replaced spans (in order, non-overlapping). */
  replace(originalLine: number, line: string, spans: readonly { start: number; end: number; after: string }[]): void {
    let text = "";
    let cursor = 0;
    for (const span of spans) {
      text += line.slice(cursor, span.start);
      this.differences.push({ type: "replaced-span", originalLine, derivativeLine: this.out.length + 1, column: text.length, before: line.slice(span.start, span.end), after: span.after });
      text += span.after;
      cursor = span.end;
    }
    this.out.push(text + line.slice(cursor));
  }

  insert(afterOriginalLine: number, text: string): void {
    this.out.push(text);
    this.differences.push({ type: "inserted-line", afterOriginalLine, derivativeLine: this.out.length, text });
  }

  result(): Built {
    return { lines: this.out, differences: this.differences };
  }
}

function singleLine(label: string): void {
  if (label === "" || /[\r\n]/.test(label)) throw new DeriveError("--original-label must be one non-empty line of text.");
}

function provenanceFields(label: string, originalSha256: string, derivedAt: string, kind: DeriveKind): string {
  return `original ${label}; original sha256 ${originalSha256}; derivedAt ${derivedAt}; tool ${DERIVE_TOOL}; kind ${kind}`;
}

function deriveCspHash(text: string, lines: readonly string[], label: string, originalSha256: string, derivedAt: string): Built {
  if (label.includes("--")) throw new DeriveError("--original-label must not contain \"--\": it is written into an HTML comment.");
  const styleTags = text.match(/<style\b/gi) ?? [];
  const styles = [...text.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  if (styleTags.length !== 1 || styles.length !== 1) throw new DeriveError("The page must hold exactly one plain <style> element.");
  const hash = `sha256-${createHash("sha256").update(styles[0]?.[1] ?? "", "utf8").digest("base64")}`;

  const metas = lines.flatMap((line, i) => (CSP_META.test(line) ? [i] : []));
  if (metas.length !== 1) throw new DeriveError("The page must hold exactly one Content-Security-Policy meta element, alone on its line.");
  const bodies = lines.flatMap((line, i) => (/^\s*<body>\s*$/.test(line) ? [i] : []));
  if (bodies.length !== 1) throw new DeriveError("The page must hold exactly one <body> tag, alone on its line.");
  const metaIndex = metas[0] as number;
  const bodyIndex = bodies[0] as number;
  const metaLine = lines[metaIndex] as string;
  const start = metaLine.indexOf(UNSAFE_INLINE);
  if (start < 0 || metaLine.indexOf(UNSAFE_INLINE, start + 1) >= 0) throw new DeriveError(`The Content-Security-Policy meta must hold the token ${UNSAFE_INLINE} exactly once.`);
  if (bodyIndex < metaIndex) throw new DeriveError("<body> must come after the Content-Security-Policy meta.");

  const banner =
    `<p>SECURITY-CORRECTED DERIVATIVE of ${escapeHtml(label)}. Only the Content-Security-Policy changed ('unsafe-inline' replaced by the stylesheet's sha256 hash), ` +
    `plus this banner and the provenance comment. Original sha256: ${originalSha256}, held privately.</p>`;
  const editor = new LineEditor();
  lines.forEach((line, i) => {
    if (i === metaIndex) {
      editor.replace(i + 1, line, [{ start, end: start + UNSAFE_INLINE.length, after: `'${hash}'` }]);
      editor.insert(i + 1, `<!-- ${provenanceFields(label, originalSha256, derivedAt, "csp-hash")} -->`);
    } else {
      editor.keep(line);
      if (i === bodyIndex) editor.insert(i + 1, banner);
    }
  });
  return editor.result();
}

function deriveRedactEmail(lines: readonly string[], label: string, originalSha256: string, derivedAt: string): Built {
  if (new RegExp(EMAIL.source).test(label)) throw new DeriveError("--original-label must not contain an e-mail address.");
  const editor = new LineEditor();
  let redactions = 0;
  const body = new LineEditor();
  lines.forEach((line, i) => {
    const spans = [...line.matchAll(EMAIL)].map((m) => ({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, after: REDACTED_EMAIL }));
    redactions += spans.length;
    if (spans.length === 0) body.keep(line);
    else body.replace(i + 1, line, spans);
  });
  if (redactions === 0) throw new DeriveError("The file holds no e-mail address; there is nothing to redact.");
  const header = [
    `# DERIVATIVE with ${redactions} e-mail address${redactions === 1 ? "" : "es"} redacted; label: ${label}`,
    `# original sha256: ${originalSha256}`,
    `# derivedAt: ${derivedAt}`,
    `# tool: ${DERIVE_TOOL}`,
    "# kind: redact-email",
    `# redactions: ${redactions}`,
  ];
  header.forEach((text) => editor.insert(0, text));
  for (const line of body.out) editor.keep(line);
  // The body's spans moved down by the header; its own numbering was made against the body alone.
  for (const d of body.differences) {
    if (d.type === "replaced-span") editor.differences.push({ ...d, derivativeLine: d.derivativeLine + header.length });
  }
  return editor.result();
}

/**
 * Undoes `differences` on `derivative` and says whether the original bytes come back exactly. Any recorded text that is not
 * where the record says it is counts as "not reversible".
 */
export function isReversible(original: Buffer, derivative: Buffer, differences: readonly Difference[]): boolean {
  try {
    const text = derivative.toString("utf8");
    const eol = lineEnding(text);
    const lines = text.split(eol);
    const spans = differences.filter((d): d is ReplacedSpan => d.type === "replaced-span").sort((a, b) => b.derivativeLine - a.derivativeLine || b.column - a.column);
    for (const span of spans) {
      const line = lines[span.derivativeLine - 1];
      if (line === undefined || line.slice(span.column, span.column + span.after.length) !== span.after) return false;
      lines[span.derivativeLine - 1] = line.slice(0, span.column) + span.before + line.slice(span.column + span.after.length);
    }
    const inserted = differences.filter((d): d is InsertedLine => d.type === "inserted-line").sort((a, b) => b.derivativeLine - a.derivativeLine);
    for (const ins of inserted) {
      if (lines[ins.derivativeLine - 1] !== ins.text) return false;
      lines.splice(ins.derivativeLine - 1, 1);
    }
    return Buffer.from(lines.join(eol), "utf8").equals(original);
  } catch {
    return false;
  }
}

function recorded(kind: DeriveKind, d: Difference): RecordedDifference {
  if (kind === "csp-hash" || d.type === "inserted-line") return d;
  const { before, ...rest } = d;
  return { ...rest, beforeSha256: sha256(before), beforeUtf8Bytes: Buffer.byteLength(before, "utf8") };
}

function writeNew(path: string, bytes: Buffer | string): void {
  writeFileSync(path, bytes, { flag: "wx" });
}

/** Writes the derivative and its record; returns the record. Nothing is left behind when it throws. */
export function deriveEvidence(options: DeriveOptions): DeriveRecord {
  const inPath = resolve(options.inPath);
  const outPath = resolve(options.outPath);
  const recordPath = resolve(options.recordPath);
  singleLine(options.originalLabel);
  if (new Set([inPath, outPath, recordPath]).size !== 3) throw new DeriveError("--in, --out and --record must be three different files.");
  for (const [name, path] of [["--out", outPath], ["--record", recordPath]] as const) {
    if (exists(path)) throw new DeriveError(`${name} ${path} already exists; a derivative never overwrites anything.`);
  }
  let original: Buffer;
  try {
    original = readFileSync(inPath);
  } catch (error) {
    throw new DeriveError(`--in cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = original.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(original)) throw new DeriveError("--in is not valid UTF-8; refusing to derive from it.");

  const originalSha256 = sha256(original);
  const derivedAt = (options.now ?? (() => new Date()))().toISOString();
  const eol = lineEnding(text);
  const lines = text.split(eol);
  const built =
    options.kind === "csp-hash"
      ? deriveCspHash(text, lines, options.originalLabel, originalSha256, derivedAt)
      : deriveRedactEmail(lines, options.originalLabel, originalSha256, derivedAt);
  const bytes = Buffer.from(built.lines.join(eol), "utf8");

  mkdirSync(dirname(outPath), { recursive: true });
  mkdirSync(dirname(recordPath), { recursive: true });
  const created: string[] = [];
  try {
    (options.writeDerivative ?? writeNew)(outPath, bytes);
    created.push(outPath);
    const final = readFileSync(outPath);
    const derivativeSha256 = sha256(final);
    if (final.toString("utf8").includes(derivativeSha256)) throw new DeriveError("The derivative would contain its own hash.");
    if (!isReversible(original, final, built.differences)) {
      throw new DeriveError("REVERSIBILITY CHECK failed: removing the inserted lines and undoing the replacements does not give back the original bytes.");
    }
    const record: DeriveRecord = {
      kind: options.kind,
      originalLabel: options.originalLabel,
      originalSha256,
      originalBytes: original.length,
      derivativeSha256,
      derivativeBytes: final.length,
      derivedAt,
      tool: DERIVE_TOOL,
      differences: built.differences.map((d) => recorded(options.kind, d)),
      reversibleToOriginal: true,
    };
    writeNew(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    created.push(recordPath);
    return record;
  } catch (error) {
    for (const path of created) rmSync(path, { force: true });
    throw error;
  }
}
