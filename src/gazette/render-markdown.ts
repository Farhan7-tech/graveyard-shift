/** The Gazette as Markdown: the same document as the HTML, in plain sections and pipe tables. */
import type { Block, Cell, GazetteDocument, Section, Span } from "./doc.js";
import { spansOf } from "./doc.js";
import { safeHref } from "./render-html.js";

/** Backslash-escapes the characters Markdown would act on, and puts the text on one line. */
export function escapeMarkdown(text: string): string {
  return text
    .replaceAll(/\s+/g, " ")
    .replaceAll(/[\\`*_[\]<>]/g, (ch) => `\\${ch}`)
    .replaceAll("&", "&amp;");
}

/** Inline code whose fence is longer than any run of backticks inside. */
function codeSpan(text: string): string {
  const flat = text.replaceAll(/\s+/g, " ");
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

function hrefMarkdown(href: string): string {
  // Unlike HTML IDs, GitHub fragments are generated from visible headings.
  if (href === "#action-list") return "#full-action-list";
  if (href === "#gate") return "#gate-and-pull-requests";
  return href.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("<", "%3C").replaceAll(">", "%3E");
}

function spanMarkdown(span: Span): string {
  if (typeof span === "string") return escapeMarkdown(span);
  let md = span.code === true ? codeSpan(span.text) : escapeMarkdown(span.text);
  if (span.strong === true) md = `**${md}**`;
  const href = span.href === undefined ? null : safeHref(span.href);
  return href === null ? md : `[${md}](${hrefMarkdown(href)})`;
}

function cellMarkdown(cell: Cell): string {
  return spansOf(cell).map(spanMarkdown).join("");
}

function escapePipes(text: string): string {
  return text.replaceAll("|", String.raw`\|`);
}

function tableCell(cell: Cell): string {
  return escapePipes(cellMarkdown(cell));
}

function tableMarkdown(block: Extract<Block, { kind: "table" }>): string {
  const head = `| ${block.head.map((h) => escapePipes(escapeMarkdown(h))).join(" | ")} |`;
  const rule = `| ${block.head.map(() => "---").join(" | ")} |`;
  const rows = block.rows.map((row) => `| ${row.map(tableCell).join(" | ")} |`);
  return [`**${escapeMarkdown(block.caption)}**`, "", head, rule, ...rows].join("\n");
}

function blockMarkdown(block: Block, level: number): string {
  switch (block.kind) {
    case "paragraph":
      return cellMarkdown(block.text);
    case "list":
      return block.items.map((i) => `- ${cellMarkdown(i)}`).join("\n");
    case "facts":
      return block.items.map((f) => `- **${escapeMarkdown(f.label)}:** ${cellMarkdown(f.value)}`).join("\n");
    case "table":
      return tableMarkdown(block);
    case "heading":
      return `${"#".repeat(level)} ${escapeMarkdown(block.text)}`;
    case "box":
      return [`${"#".repeat(level)} ${escapeMarkdown(block.title)}`, ...block.blocks.map((b) => blockMarkdown(b, level + 1))].join("\n\n");
  }
}

function sectionMarkdown(section: Section): string {
  return [`## ${escapeMarkdown(section.title)}`, ...section.blocks.map((b) => blockMarkdown(b, 3))].join("\n\n");
}

export function renderMarkdown(doc: GazetteDocument): string {
  const parts = [
    "# THE GRAVEYARD GAZETTE",
    `Campaign ${codeSpan(doc.campaign)} · ${escapeMarkdown(doc.dateUtc)} (UTC) · printed ${escapeMarkdown(doc.printedUtc)}`,
    ...doc.sections.map(sectionMarkdown),
    `*Generated ${escapeMarkdown(doc.generatedAt)} from the campaign's ledgers and logs. This file is rewritten from scratch on every run.*`,
  ];
  return `${parts.join("\n\n")}\n`;
}
