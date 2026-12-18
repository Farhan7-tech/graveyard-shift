import { describe, expect, it } from "vitest";
import { stripJavaComments } from "../../src/agents/java-comments.js";

describe("stripJavaComments", () => {
  it("removes line, block and Javadoc comments and keeps the line count", () => {
    const source = ["int a; // note", "/* one", "two */ int b;", "/** doc */", "int c;"].join("\n");
    const stripped = stripJavaComments(source);
    expect(stripped).not.toMatch(/note|one|two|doc/);
    expect(stripped.split("\n")).toHaveLength(source.split("\n").length);
    expect(stripped).toContain("int b;");
    expect(stripped).toContain("int c;");
  });

  it("leaves comment markers inside string literals, text blocks and character literals alone", () => {
    const source = [
      'String a = "http://x // y /* z */";',
      "char c = '\"'; // gone",
      'String t = """',
      "  // inside a text block",
      '  """;',
      'String e = "quote \\" // still a string";',
    ].join("\n");
    const stripped = stripJavaComments(source);
    expect(stripped).toContain('"http://x // y /* z */"');
    expect(stripped).toContain("// inside a text block");
    expect(stripped).toContain('"quote \\" // still a string"');
    expect(stripped).not.toContain("gone");
  });

  it("removes comments written with unicode escapes, which Java reads before tokenising", () => {
    const stripped = stripJavaComments("int a; \\u002f\\u002f the writer says SUPPORTED\nint b; \\u002f\\u002a hidden \\u002a\\u002f int c;");
    expect(stripped).not.toMatch(/SUPPORTED|hidden/);
    expect(stripped).toContain("int a;");
    expect(stripped).toContain("int c;");
  });

  it("does not treat an escaped backslash before u as a unicode escape", () => {
    const source = 'String s = "\\\\u002f\\\\u002f kept";';
    expect(stripJavaComments(source)).toBe(source);
  });

  it("drops an unterminated block comment to the end", () => {
    expect(stripJavaComments("int a; /* never closed\nmore")).not.toContain("never");
  });
});
