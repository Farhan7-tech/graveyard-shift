/**
 * Turns the wikitext of a Wikipedia revision into readable plain text that keeps what the API's plain-text extract
 * drops: tables. Every table row becomes one line, `cell | cell | cell` (a header row starts with `[header]`), so a
 * quote of a row is a quote of one line. Headings stay as `== Title ==`, lists as `- item`.
 *
 * This is a deliberately small converter, not a MediaWiki parser. Templates are replaced by their visible
 * argument (citation, navigation and maintenance templates are dropped), links by their label, markup by its text.
 * What it cannot read is kept as text rather than guessed: the stored text is what the Auditor's quotes are checked
 * against, and it is hashed in the lock.
 */

/** Stands for a literal pipe produced by a template, so it is not mistaken for a table separator. */
const PIPE = "\uE000";
const MAX_TEMPLATE_PASSES = 12;

/** Templates that show nothing in the text: citations, notes, navigation and maintenance markers. */
const DROPPED_TEMPLATE_NAMES = [
  "cite",
  "citation",
  "efn",
  "sfn",
  "sfnp",
  "harv",
  "harvnb",
  "refn",
  "notelist",
  "reflist",
  "main",
  "see also",
  "further",
  "redirect",
  "about",
  "distinguish",
  "short description",
  "use ",
  "pp",
  "anchor",
  "clear",
  "toc",
  "authority control",
  "commons",
  "wikisource",
  "webarchive",
  "better source",
  "citation needed",
  "cn",
  "fact",
  "clarify",
  "failed verification",
  "update",
  "dead link",
  "ref",
  "r",
  "cbignore",
  "multiple issues",
  "more citations needed",
  "unreferenced",
  "primary source",
  "original research",
  "sister project",
  "portal",
  "wikidata",
  "wikt",
];
const DROPPED_TEMPLATE = new RegExp(String.raw`^(?:${DROPPED_TEMPLATE_NAMES.join("|")})\b`);
/** Templates whose last positional argument is the text. */
const LAST_ARGUMENT_TEMPLATE = /^(lang|langx|lang-[a-z-]+|transl|translit|tlit)$/;
const NAMED_ARGUMENT = /^[A-Za-z][\w -]*=/;
/** Argument-less templates that stand for a word in a table cell, e.g. `{{yes}}`; every other argument-less template shows nothing. */
const VISIBLE_WORD_TEMPLATE = /^(yes|no|n\/a|na|partial|unknown|dunno|tba|tbd|maybe|nay|ya)$/;

const ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "\u2013",
  mdash: "\u2014",
  minus: "\u2212",
  thinsp: " ",
  hellip: "\u2026",
};

function decodeEntities(text: string): string {
  return text.replaceAll(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return ENTITIES[body] ?? whole;
  });
}

function stripMarkup(text: string): string {
  return text
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<ref\b[^>]*\/>/gi, "")
    .replaceAll(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, "")
    .replaceAll(/<br\s*\/?>/gi, " ")
    .replaceAll(/<\/?[a-zA-Z][^>]*>/g, "");
}

/** Files, images and categories vanish; other links show their label (or target). */
function resolveLinks(text: string): string {
  const withoutFiles = text.replaceAll(/\[\[(?:File|Image|Category):[^\]]*\]\]/gi, "");
  const internal = rewriteInternalLinks(rewriteInternalLinks(withoutFiles, true), false);
  return rewriteBareExternalLinks(rewriteLabelledExternalLinks(internal));
}

/**
 * Rewrites `[[:?target|label]]` to its label (`piped`) or `[[:?target]]` to its target, in one linear scan. The
 * first "]" after a "[[" ends the candidate; every "[[" before that "]" sees the same end, so a failed candidate
 * is never re-scanned.
 */
function rewriteInternalLinks(text: string, piped: boolean): string {
  let out = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf("[[", from);
    if (open < 0) break;
    const close = text.indexOf("]", open + 2);
    if (close < 0) break;
    if (text[close + 1] !== "]") {
      from = close + 1;
      continue;
    }
    const inside = text.slice(open + 2, close);
    const bar = inside.indexOf("|");
    if (piped && bar < 0) {
      from = close + 1;
      continue;
    }
    if (!piped && bar >= 0) {
      // The target may not hold "|": only a "[[" that starts after the last one can still match.
      from = Math.max(open + 1, open + 2 + inside.lastIndexOf("|") - 1);
      continue;
    }
    out += text.slice(copied, open) + (piped ? inside.slice(bar + 1) : inside.replace(/^:/, ""));
    copied = close + 2;
    from = copied;
  }
  return out + text.slice(copied);
}

const SCHEME_AND_SLASHES = /(?:https?:)?\/\//y;
const NON_BLANKS = /\S*/y;
const BLANKS = /\s*/y;
const ADDRESS_BODY = /[^\s\]]*/y;

/** The end of the match of the sticky `pattern` at `position`, or -1 when it does not match there. */
function matchEnd(pattern: RegExp, text: string, position: number): number {
  pattern.lastIndex = position;
  const match = pattern.exec(text);
  return match === null ? -1 : position + match[0].length;
}

/** Rewrites `[url]` (url starting `http://`, `https://` or `//`) to the url itself, in one linear scan. */
function rewriteBareExternalLinks(text: string): string {
  let out = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf("[", from);
    if (open < 0) break;
    const bodyStart = matchEnd(SCHEME_AND_SLASHES, text, open + 1);
    if (bodyStart < 0) {
      from = open + 1;
      continue;
    }
    const bodyEnd = matchEnd(ADDRESS_BODY, text, bodyStart);
    if (bodyEnd === bodyStart || text[bodyEnd] !== "]") {
      // Every "[" inside this run of address characters ends the run at the same place and fails the same way.
      from = bodyEnd;
      continue;
    }
    out += text.slice(copied, open) + text.slice(open + 1, bodyEnd);
    copied = bodyEnd + 1;
    from = copied;
  }
  return out + text.slice(copied);
}

/**
 * Rewrites `[url label]` (url starting `http://`, `https://` or `//`) to its label, in one linear scan. The url
 * is the whole run of non-blank characters; a failed candidate fails for every "[" inside that run, so the scan
 * resumes after it.
 */
function rewriteLabelledExternalLinks(text: string): string {
  let out = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf("[", from);
    if (open < 0) break;
    const urlStart = matchEnd(SCHEME_AND_SLASHES, text, open + 1);
    if (urlStart < 0) {
      from = open + 1;
      continue;
    }
    const urlEnd = matchEnd(NON_BLANKS, text, urlStart);
    if (urlEnd >= text.length) break;
    if (urlEnd === urlStart) {
      from = open + 1;
      continue;
    }
    const blanksEnd = matchEnd(BLANKS, text, urlEnd);
    const close = text.indexOf("]", blanksEnd);
    if (close < 0) break;
    // The label needs a character: when the blanks run into "]", it may take the last blank.
    const labelStart = close === blanksEnd ? blanksEnd - 1 : blanksEnd;
    if (labelStart <= urlEnd) {
      from = urlEnd;
      continue;
    }
    out += text.slice(copied, open) + text.slice(labelStart, close);
    copied = close + 1;
    from = copied;
  }
  return out + text.slice(copied);
}

function isNamedArgument(arg: string): boolean {
  return NAMED_ARGUMENT.test(arg);
}

function renderTemplate(inner: string): string {
  const parts = inner.split("|").map((p) => p.trim());
  const name = (parts[0] ?? "").toLowerCase().replaceAll("_", " ");
  if (name === "!") return PIPE;
  if (name === "=") return "=";
  if (DROPPED_TEMPLATE.test(name)) return "";
  const positional = parts.slice(1).filter((a) => a !== "" && !isNamedArgument(a));
  if (LAST_ARGUMENT_TEMPLATE.test(name)) return positional.at(-1) ?? "";
  if (positional.length > 0) return positional.join(" ");
  return VISIBLE_WORD_TEMPLATE.test(name) ? name : "";
}

/** Replaces templates innermost first, so arguments that hold templates are already resolved. */
function resolveTemplates(text: string): string {
  let current = text;
  for (let pass = 0; pass < MAX_TEMPLATE_PASSES; pass += 1) {
    const next = current.replaceAll(/\{\{([^{}]*)\}\}/g, (_whole, inner: string) => renderTemplate(inner));
    if (next === current) break;
    current = next;
  }
  return current;
}

function tidyCell(text: string): string {
  return text.replaceAll("'''", "").replaceAll("''", "").replaceAll(/\s+/g, " ").trim();
}

const ATTRIBUTE_NAME = /[\w-]+/y;
const UNQUOTED_VALUE = /[^\s|]+/y;

/** The end of the `name = value` attribute at `start` and the blanks after it, or -1. A quote that never closes starts an unquoted value. */
function attributeEnd(text: string, start: number): number {
  const nameEnd = matchEnd(ATTRIBUTE_NAME, text, start);
  if (nameEnd < 0) return -1;
  const equalsAt = matchEnd(BLANKS, text, nameEnd);
  if (text[equalsAt] !== "=") return -1;
  const valueStart = matchEnd(BLANKS, text, equalsAt + 1);
  const quote = text[valueStart];
  let valueEnd = -1;
  if (quote === '"' || quote === "'") {
    const closing = text.indexOf(quote, valueStart + 1);
    if (closing >= 0) valueEnd = closing + 1;
  }
  if (valueEnd < 0) valueEnd = matchEnd(UNQUOTED_VALUE, text, valueStart);
  return valueEnd < 0 ? -1 : matchEnd(BLANKS, text, valueEnd);
}

/**
 * How much of a cell is its attributes: blanks, one or more `name=value` attributes and a single "|" (`style="x" | text`).
 * Zero when the cell has none. One left-to-right pass, so a hostile cell cannot make it backtrack.
 */
function cellAttributesLength(cell: string): number {
  let position = matchEnd(BLANKS, cell, 0);
  let end = attributeEnd(cell, position);
  if (end < 0) return 0;
  while (end >= 0) {
    position = end;
    end = attributeEnd(cell, position);
  }
  return cell[position] === "|" && cell[position + 1] !== "|" ? position + 1 : 0;
}

function cellsOf(line: string, separator: RegExp): string[] {
  return line.split(separator).map((cell) => tidyCell(cell.slice(cellAttributesLength(cell))));
}

interface TableState {
  header: boolean;
  cells: string[];
}

function flushRow(state: TableState, out: string[]): void {
  const cells = [...state.cells];
  while (cells.length > 0 && cells.at(-1) === "") cells.pop();
  if (cells.length > 0) out.push(`${state.header ? "[header] " : ""}${cells.join(" | ")}`);
  state.header = false;
  state.cells = [];
}

/** One line inside a table; returns false when the table ended. */
function tableLine(line: string, state: TableState, out: string[]): boolean {
  const text = line.trim();
  if (text.startsWith("|}")) {
    flushRow(state, out);
    return false;
  }
  if (text.startsWith("|-")) {
    flushRow(state, out);
  } else if (text.startsWith("|+")) {
    out.push(`caption: ${tidyCell(text.slice(2))}`);
  } else if (text.startsWith("!")) {
    state.header = true;
    state.cells.push(...cellsOf(text.slice(1), /!!|\|\|/));
  } else if (text.startsWith("|")) {
    state.cells.push(...cellsOf(text.slice(1), /\|\|/));
  } else if (text !== "" && state.cells.length > 0) {
    state.cells[state.cells.length - 1] = tidyCell(`${state.cells.at(-1) ?? ""} ${text}`);
  }
  return true;
}

const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** `== Title ==`: the marker (2 to 6 "=") and the title between the two markers, or null. No backtracking. */
function parseHeading(line: string): { marker: string; title: string } | null {
  const text = line.trim();
  let run = 0;
  while (run < 6 && text[run] === "=") run += 1;
  for (let size = run; size >= 2; size -= 1) {
    const marker = "=".repeat(size);
    if (text.length < 2 * size || !text.endsWith(marker)) continue;
    const title = text.slice(size, text.length - size).trim();
    if (!LINE_TERMINATOR.test(title)) return { marker, title };
  }
  return null;
}

/** The text of a list item (`*`, `#`, `:` or `;` markers), or null when the line is not one. */
function listItemText(line: string): string | null {
  const text = line.trim();
  let markers = 0;
  while (markers < text.length && "*#:;".includes(text.charAt(markers))) markers += 1;
  if (markers === 0) return null;
  const content = text.slice(markers).trimStart();
  return LINE_TERMINATOR.test(content) ? null : content;
}

function proseLine(line: string): string {
  const heading = parseHeading(line);
  if (heading !== null) return `${heading.marker} ${tidyCell(heading.title)} ${heading.marker}`;
  const item = listItemText(line);
  if (item !== null) return `- ${tidyCell(item)}`;
  return tidyCell(line);
}

function convertLines(text: string): string[] {
  const out: string[] = [];
  const state: TableState = { header: false, cells: [] };
  let depth = 0;
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("{|")) {
      depth += 1;
      if (depth === 1) flushRow(state, out);
    } else if (depth > 0) {
      if (!tableLine(line, state, out)) depth -= 1;
    } else if (!line.trim().startsWith("__")) {
      out.push(proseLine(line));
    }
  }
  flushRow(state, out);
  return out;
}

/** Readable text of a wikitext page. One table row is one line. */
export function wikitextToText(wikitext: string): string {
  const unified = wikitext.replaceAll(/\r\n?/g, "\n");
  const resolved = resolveTemplates(resolveLinks(stripMarkup(unified)));
  const lines = convertLines(resolved);
  const text = decodeEntities(lines.join("\n")).replaceAll(PIPE, "|").replaceAll(/\n{3,}/g, "\n\n").trim();
  return `${text}\n`;
}
