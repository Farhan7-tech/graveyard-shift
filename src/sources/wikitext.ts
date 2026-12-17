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
const DROPPED_TEMPLATE = /^(cite|citation|efn|sfn|sfnp|harv|harvnb|refn|notelist|reflist|main|see also|further|redirect|about|distinguish|short description|use |pp|anchor|clear|toc|authority control|commons|wikisource|webarchive|better source|citation needed|cn|fact|clarify|failed verification|update|dead link|ref|r|cbignore|multiple issues|more citations needed|unreferenced|primary source|original research|sister project|portal|wikidata|wikt)\b/;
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
  return text
    .replaceAll(/\[\[(?:File|Image|Category):[^\]]*\]\]/gi, "")
    .replaceAll(/\[\[:?([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replaceAll(/\[\[:?([^\]|]*)\]\]/g, "$1")
    .replaceAll(/\[(?:https?:)?\/\/\S+\s+([^\]]+)\]/g, "$1")
    .replaceAll(/\[((?:https?:)?\/\/[^\s\]]+)\]/g, "$1");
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

const CELL_ATTRIBUTES = /^\s*(?:[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s|]+)\s*)+\|(?!\|)/;

function cellsOf(line: string, separator: RegExp): string[] {
  return line.split(separator).map((cell) => tidyCell(cell.replace(CELL_ATTRIBUTES, "")));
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

function proseLine(line: string): string {
  const heading = /^(={2,6})\s*(.*?)\s*\1\s*$/.exec(line.trim());
  if (heading?.[2] !== undefined) return `${heading[1]} ${tidyCell(heading[2])} ${heading[1]}`;
  const item = /^[*#:;]+\s*(.*)$/.exec(line.trim());
  if (item?.[1] !== undefined) return `- ${tidyCell(item[1])}`;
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
