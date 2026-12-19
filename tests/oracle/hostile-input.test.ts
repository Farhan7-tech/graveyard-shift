import { describe, expect, it } from "vitest";
import { extractJavaStringLiterals } from "../../src/oracle/java-literals.js";

const HOSTILE_LENGTH = 100_000;
const TIME_BUDGET_MS = 2_000;

const values = (source: string): string[] => extractJavaStringLiterals(source).map((l) => l.value);

describe("text block trailing blanks", () => {
  it("strips trailing spaces and tabs of every line and nothing else", () => {
    const source = 'String t = """\n    a \t \n    b\u00a0\n    """;';
    expect(values(source)).toEqual(["a\nb\u00a0\n"]);
  });

  it("decodes the escapes a text block allows", () => {
    const source = String.raw`String t = """
    x\ty\s\"z\'\\w
    """;`;
    expect(values(source)).toEqual(['x\ty "z\'\\w\n']);
  });

  it("joins a line ended by a backslash", () => {
    expect(values('String t = """\n    a\\\n    b\n    """;')).toEqual(["ab\n"]);
  });

  it("stays linear on a long run of blanks inside a line", () => {
    const blanks = " \t".repeat(HOSTILE_LENGTH / 2);
    const started = performance.now();
    const found = values(`String t = """\n    a${blanks}b${blanks}\n    c\n    """;`);
    expect(performance.now() - started).toBeLessThan(TIME_BUDGET_MS);
    expect(found).toEqual([`a${blanks}b\nc\n`]);
  });
});
