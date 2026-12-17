import { describe, expect, it } from "vitest";
import { extractJavadoc, extractSourceComments } from "../../src/sources/java.js";
import { wikitextToText } from "../../src/sources/wikitext.js";

/** Long enough that a quadratic or exponential pattern needs minutes, short enough for milliseconds of linear work. */
const HOSTILE_LENGTH = 200_000;
const TIME_BUDGET_MS = 2_000;

function within<T>(action: () => T): T {
  const started = performance.now();
  try {
    return action();
  } finally {
    expect(performance.now() - started).toBeLessThan(TIME_BUDGET_MS);
  }
}

describe("wikitext links", () => {
  it("rewrites piped and plain internal links, with an optional leading colon", () => {
    expect(wikitextToText("[[a|b]] [[c]] [[:d|e]] [[:f]] [[g|h|i]]")).toBe("b c e f h|i\n");
  });

  it("resolves a link whose label holds the start of another link", () => {
    expect(wikitextToText("[[x|[[y]]]]")).toBe("y\n");
    expect(wikitextToText("[[a|b [[c]]")).toBe("b [[c\n");
    expect(wikitextToText("[[a [[b]] [[c|d]]")).toBe("a [[b d\n");
  });

  it("leaves unclosed internal links as text", () => {
    expect(wikitextToText("[[a] [[b")).toBe("[[a] [[b\n");
  });

  it("rewrites external links that have a label and keeps a bare one as its address", () => {
    const out = wikitextToText("[https://e.example label] [//x.example two words] [http://a b] [https://bare.example]");
    expect(out).toBe("label two words b https://bare.example\n");
  });

  it("needs a label for an external link and takes the last blank when nothing else is left", () => {
    expect(wikitextToText("a[//x ]b")).toBe("a[//x ]b\n");
    expect(wikitextToText("a[//x  ]b")).toBe("a b\n");
    expect(wikitextToText("[// x] [//y z]")).toBe("[// x] z\n");
  });

  it("stays linear on many unclosed internal links", () => {
    const out = within(() => wikitextToText(`${"[[a ".repeat(HOSTILE_LENGTH / 4)}]`));
    expect(out.startsWith("[[a [[a")).toBe(true);
    const other = within(() => wikitextToText(`${"[[a|".repeat(HOSTILE_LENGTH / 4)}]`));
    expect(other.endsWith("]\n")).toBe(true);
  });

  it("stays linear on many external links without a closing bracket", () => {
    const out = within(() => wikitextToText("[//a ".repeat(HOSTILE_LENGTH / 5)));
    expect(out.startsWith("[//a [//a")).toBe(true);
    const unbroken = within(() => wikitextToText("[//a".repeat(HOSTILE_LENGTH / 4)));
    expect(unbroken.startsWith("[//a[//a")).toBe(true);
    const spaced = within(() => wikitextToText(`${"[//a ]".repeat(HOSTILE_LENGTH / 6)}`));
    expect(spaced.startsWith("[//a ]")).toBe(true);
  });
});

describe("wikitext headings, list items and table cells", () => {
  it("reads headings with two to six equals signs", () => {
    expect(wikitextToText("== A ==")).toBe("== A ==\n");
    expect(wikitextToText("=== a ==")).toBe("== = a ==\n");
    expect(wikitextToText("==a===")).toBe("== a= ==\n");
    expect(wikitextToText("======")).toBe("===  ===\n");
    expect(wikitextToText("= not =")).toBe("= not =\n");
    expect(wikitextToText("== open")).toBe("== open\n");
  });

  it("reads list items of any marker mix", () => {
    expect(wikitextToText("* a\n#: b\n;c")).toBe("- a\n- b\n- c\n");
  });

  it("stays linear on a long run of blanks after heading and list markers", () => {
    const blanks = " ".repeat(HOSTILE_LENGTH);
    expect(within(() => wikitextToText(`==a${blanks}b`))).toBe("==a b\n");
    expect(within(() => wikitextToText(`==a${blanks}b${blanks}==`))).toBe("== a b ==\n");
    expect(within(() => wikitextToText(`*${blanks}x\u2028y`))).toBe("* x y\n");
    expect(within(() => wikitextToText(`*${blanks}x`))).toBe("- x\n");
  });

  const table = (cell: string): string => `{|\n|-\n|${cell}\n|}`;

  it("strips cell attributes, quoted or not", () => {
    expect(wikitextToText(table(" a=1 b=\"x y\" c='z' | text || other"))).toBe("text | other\n");
    expect(wikitextToText(table(' data-x="a|b"|text'))).toBe("text\n");
    expect(wikitextToText(table(" colspan = 2 | text"))).toBe("text\n");
  });

  it("keeps a cell that only looks like it has attributes", () => {
    expect(wikitextToText(table(" plain | text"))).toBe("plain | text\n");
    expect(wikitextToText(table(" a=b || c"))).toBe("a=b | c\n");
    expect(wikitextToText(table(' a="b'))).toBe('a="b\n');
  });

  it("stays linear on a cell of ambiguous attributes", () => {
    const cell = ` a=${"b=".repeat(HOSTILE_LENGTH / 2)}`;
    expect(within(() => wikitextToText(table(cell)))).toBe(`${cell.trim()}\n`);
    const quotes = ` a="${'b="'.repeat(HOSTILE_LENGTH / 3)}`;
    expect(within(() => wikitextToText(table(quotes)))).toBe(`${quotes.trim()}\n`);
  });
});

describe("wikitext templates", () => {
  it("drops maintenance templates only when the name is a whole word", () => {
    expect(wikitextToText("A{{cite web|x}}B{{mainframe|y}}C{{use dmy dates}}D{{r|z}}E{{rx|w}}")).toBe("AByCDEw\n");
  });
});

describe("Java comment extraction", () => {
  it("skips comment markers inside literals and keeps the declaration of a Javadoc block", () => {
    const source = [
      'class X { String s = "// not a comment"; char c = \'"\'; String t = """ /* nor this */ """;',
      "  // a line comment",
      "  /** doc */",
      "  void f() {}",
      "}",
    ].join("\n");
    expect(extractJavadoc(source)).toEqual([{ line: 3, declaration: "void f()", text: "doc" }]);
    expect(extractSourceComments(source).map((c) => c.text)).toEqual(["a line comment"]);
  });

  it("stays linear on a long run of blanks inside a block comment line", () => {
    const blanks = " \t".repeat(HOSTILE_LENGTH / 2);
    const blocks = within(() => extractJavadoc(`/** a${blanks}b${blanks}\n * c */\nclass X {}`));
    expect(blocks).toEqual([{ line: 1, declaration: "class X", text: `a${blanks}b\nc` }]);
  });
});
