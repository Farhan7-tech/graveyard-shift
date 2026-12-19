/**
 * The Gazette as a neutral document: sections of blocks. The HTML and the Markdown renderers both walk this one
 * structure, so the two files always say the same thing. Every string in it is plain text; the renderers escape.
 */

/** A run of text: plain, or with a link, code or strong style. */
export type Span =
  | string
  | { readonly text: string; readonly href?: string; readonly code?: boolean; readonly strong?: boolean };

/** One span or several. */
export type Cell = Span | readonly Span[];

export interface Fact {
  readonly label: string;
  readonly value: Cell;
}

export type Block =
  | { readonly kind: "paragraph"; readonly text: Cell }
  | { readonly kind: "list"; readonly items: readonly Cell[] }
  | { readonly kind: "facts"; readonly items: readonly Fact[] }
  | { readonly kind: "table"; readonly caption: string; readonly head: readonly string[]; readonly rows: readonly (readonly Cell[])[] }
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "box"; readonly title: string; readonly blocks: readonly Block[] };

export interface Section {
  /** Anchor name: lower-case letters, digits and "-". */
  readonly id: string;
  readonly title: string;
  readonly blocks: readonly Block[];
}

export interface GazetteDocument {
  readonly campaign: string;
  /** The campaign's own UTC date, YYYY-MM-DD: the date of the run log's first record, or the generation date when there is no run log. */
  readonly dateUtc: string;
  /** The UTC date the page was generated, YYYY-MM-DD. */
  readonly printedUtc: string;
  readonly generatedAt: string;
  readonly sections: readonly Section[];
}

export function spansOf(cell: Cell): readonly Span[] {
  return typeof cell === "string" || !Array.isArray(cell) ? [cell as Span] : (cell as readonly Span[]);
}

/** A span's text, links and styles removed. */
export function plainText(cell: Cell): string {
  return spansOf(cell)
    .map((s) => (typeof s === "string" ? s : s.text))
    .join("");
}

export function code(text: string): Span {
  return { text, code: true };
}

export function strong(text: string): Span {
  return { text, strong: true };
}

export function link(text: string, href: string): Span {
  return { text, href };
}

/** A link when `href` is present, plain text otherwise. */
export function maybeLink(text: string, href: string | null | undefined): Span {
  return href === null || href === undefined || href === "" ? text : { text, href };
}

/** Several cells in one, separated by `separator`. */
export function joinCells(cells: readonly Cell[], separator: Span = ", "): Span[] {
  const out: Span[] = [];
  cells.forEach((cell, index) => {
    if (index > 0) out.push(separator);
    out.push(...spansOf(cell));
  });
  return out;
}

export function paragraph(text: Cell): Block {
  return { kind: "paragraph", text };
}

export function table(caption: string, head: readonly string[], rows: readonly (readonly Cell[])[]): Block {
  return { kind: "table", caption, head, rows };
}
