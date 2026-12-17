import { describe, expect, it } from "vitest";
import { extractJavaStringLiterals } from "../../src/oracle/java-literals.js";

const values = (source: string): string[] => extractJavaStringLiterals(source).map((l) => l.value);

describe("extractJavaStringLiterals", () => {
  it("finds plain literals with their lines", () => {
    const found = extractJavaStringLiterals('a("one");\nb("two", "three");');
    expect(found).toEqual([
      { value: "one", line: 1 },
      { value: "two", line: 2 },
      { value: "three", line: 2 },
    ]);
  });

  it("skips comments and character literals", () => {
    const source = ['// "not a literal"', '/* "nor this" */', "char c = '\"';", 'String s = "yes";'].join("\n");
    expect(values(source)).toEqual(["yes"]);
  });

  it("decodes escapes", () => {
    expect(values(String.raw`x("a\"b\\c\n\u0041\101");`)).toEqual(['a"b\\c\nAA']);
  });

  it("does not take // inside a literal for a comment", () => {
    expect(values('u("http://example.invalid/x"); v("y");')).toEqual(["http://example.invalid/x", "y"]);
  });

  it("reads text blocks with their indentation removed", () => {
    const source = 'String t = """\n    first\n      second\n    """;\nString u = "after";';
    expect(values(source)).toEqual(["first\n  second\n", "after"]);
  });

  it("tolerates an unterminated literal", () => {
    expect(values('String s = "open\nnext("ok");')).toContain("ok");
  });
});
