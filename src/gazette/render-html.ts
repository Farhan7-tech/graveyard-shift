/**
 * The Gazette as one self-contained HTML file: inline CSS, no script, no font, no image and no external reference.
 * Every value that comes from data (model text, source text, names) is escaped.
 */
import type { Block, Cell, GazetteDocument, Section, Span } from "./doc.js";
import { createHash } from "node:crypto";
import { spansOf } from "./doc.js";

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function hasControlOrSpace(text: string): boolean {
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) <= 0x20) return true;
  }
  return false;
}

/** A link target the page may use: http(s), an in-page anchor or a relative path. Anything with another scheme is dropped. */
export function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed === "" || hasControlOrSpace(trimmed) || trimmed.startsWith("//") || trimmed.includes("\\")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme === undefined) return trimmed;
  return scheme === "http" || scheme === "https" ? trimmed : null;
}

function spanHtml(span: Span): string {
  if (typeof span === "string") return escapeHtml(span);
  let html = escapeHtml(span.text);
  if (span.code === true) html = `<code>${html}</code>`;
  if (span.strong === true) html = `<strong>${html}</strong>`;
  const href = span.href === undefined ? null : safeHref(span.href);
  return href === null ? html : `<a href="${escapeHtml(href)}">${html}</a>`;
}

function cellHtml(cell: Cell): string {
  return spansOf(cell).map(spanHtml).join("");
}

function dataCellHtml(cell: Cell): string {
  return `<td>${cellHtml(cell)}</td>`;
}

function tableHtml(block: Extract<Block, { kind: "table" }>): string {
  const head = block.head.map((h) => `<th scope="col">${escapeHtml(h)}</th>`).join("");
  const rows = block.rows.map((row) => `<tr>${row.map(dataCellHtml).join("")}</tr>`).join("\n");
  return `<div class="scroll"><table>\n<caption>${escapeHtml(block.caption)}</caption>\n<thead><tr>${head}</tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table></div>`;
}

function blockHtml(block: Block, level: number): string {
  switch (block.kind) {
    case "paragraph":
      return `<p>${cellHtml(block.text)}</p>`;
    case "list":
      return `<ul>\n${block.items.map((i) => ["<li>", cellHtml(i), "</li>"].join("")).join("\n")}\n</ul>`;
    case "facts":
      return `<dl>\n${block.items.map((f) => ["<dt>", escapeHtml(f.label), "</dt><dd>", cellHtml(f.value), "</dd>"].join("")).join("\n")}\n</dl>`;
    case "table":
      return tableHtml(block);
    case "heading":
      return `<h${level}>${escapeHtml(block.text)}</h${level}>`;
    case "box":
      return `<aside class="box" aria-label="${escapeHtml(block.title)}">\n<h${level}>${escapeHtml(block.title)}</h${level}>\n${block.blocks.map((b) => blockHtml(b, level + 1)).join("\n")}\n</aside>`;
  }
}

function sectionHtml(section: Section): string {
  const id = escapeHtml(section.id);
  return `<section id="${id}" aria-labelledby="${id}-title">\n<h2 id="${id}-title">${escapeHtml(section.title)}</h2>\n${section.blocks.map((b) => blockHtml(b, 3)).join("\n")}\n</section>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f1e7;--paper:#fffdf8;--ink:#1d1b17;--muted:#5d574b;--rule:#2a2620;--line:#cfc6b2;--head:#ece4d1;--link:#0b4f8a;--box:#f1ead9}
@media (prefers-color-scheme:dark){:root{--bg:#14120f;--paper:#1d1a16;--ink:#ece6d8;--muted:#a79f8d;--rule:#d8cfb8;--line:#463f33;--head:#2a2620;--link:#8fc2f0;--box:#26221c}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 Georgia,"Times New Roman",serif}
.page{max-width:72rem;margin:0 auto;padding:1rem;background:var(--paper)}
header.masthead{text-align:center;border-top:4px double var(--rule);border-bottom:4px double var(--rule);padding:.75rem 0;margin-bottom:1.25rem}
header.masthead h1{margin:0;font-size:clamp(1.6rem,6vw,3rem);letter-spacing:.08em;line-height:1.1}
header.masthead p{margin:.35rem 0 0;color:var(--muted);font-size:.95rem}
h2{font-size:1.35rem;margin:1.75rem 0 .6rem;padding-bottom:.2rem;border-bottom:2px solid var(--rule);text-transform:uppercase;letter-spacing:.04em}
h3{font-size:1.1rem;margin:1.1rem 0 .4rem}
h4{font-size:1rem;margin:1rem 0 .3rem;color:var(--muted)}
p{margin:.5rem 0}
li,dd,p{overflow-wrap:anywhere}
a{color:var(--link)}
code{font:.88em/1.3 Consolas,"Courier New",monospace;overflow-wrap:anywhere}
ul{margin:.4rem 0;padding-left:1.4rem}
li{margin:.2rem 0}
dl{display:grid;grid-template-columns:minmax(9rem,16rem) 1fr;gap:.3rem 1rem;margin:.6rem 0}
dt{font-weight:700}
dd{margin:0;overflow-wrap:anywhere}
.scroll{overflow-x:auto;margin:.6rem 0}
table{border-collapse:collapse;width:100%;font-size:.92rem}
caption{caption-side:top;text-align:left;font-weight:700;padding:.3rem 0;color:var(--muted)}
th,td{border:1px solid var(--line);padding:.35rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:var(--head)}
.box{border:2px solid var(--rule);background:var(--box);padding:.5rem 1rem 1rem;margin:.8rem 0}
.box>h3{margin-top:.4rem}
footer{margin-top:2rem;border-top:1px solid var(--line);padding-top:.6rem;color:var(--muted);font-size:.85rem}
@media (max-width:40rem){dl{grid-template-columns:1fr}dt{margin-top:.4rem}.page{padding:.6rem}}
@media print{:root{--bg:#fff;--paper:#fff;--ink:#000;--muted:#333;--line:#888;--head:#eee;--box:#fff;--link:#000}body{font-size:10.5pt}.page{max-width:none;padding:0}.scroll{overflow:visible}tr,.box{break-inside:avoid}h2,h3,h4,caption{break-after:avoid}a[href^="http"]::after{content:" <" attr(href) ">";font-size:.8em;overflow-wrap:anywhere}}
`.trim();

/** The CSP source expression for one inline stylesheet: the sha256 of its exact text content. */
function styleHash(text: string): string {
  return `sha256-${createHash("sha256").update(text, "utf8").digest("base64")}`;
}

/** The complete page. */
export function renderHtml(doc: GazetteDocument): string {
  // The exact text content of the single <style> element; the CSP hash covers precisely these characters.
  const styleText = `\n${STYLE}\n`;
  const title = `The Graveyard Gazette: ${doc.campaign}`;
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src '${styleHash(styleText)}'">`,
    '<meta name="color-scheme" content="light dark">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${styleText}</style>`,
    "</head>",
    "<body>",
    '<div class="page">',
    '<header class="masthead">',
    "<h1>THE GRAVEYARD GAZETTE</h1>",
    `<p>Campaign <code>${escapeHtml(doc.campaign)}</code> · ${escapeHtml(doc.dateUtc)} (UTC) · printed ${escapeHtml(doc.printedUtc)}</p>`,
    "</header>",
    "<main>",
    doc.sections.map(sectionHtml).join("\n"),
    "</main>",
    `<footer>Generated ${escapeHtml(doc.generatedAt)} from the campaign's ledgers and logs. This file is rewritten from scratch on every run.</footer>`,
    "</div>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
