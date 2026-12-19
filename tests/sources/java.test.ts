import { describe, expect, it } from "vitest";
import { extractJavadoc, extractSourceComments, renderComments, renderJavadoc } from "../../src/sources/java.js";

const SOURCE = `/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.
 */
package a.b;

/**
 * Validates things.
 */
public class Thing {

    // not a Javadoc: a plain note
    private static final String URL = "http://example.invalid/not-a-comment";

    /**
     * Returns {@code true} when the code is valid.
     *
     * @param code the code
     * @return whether valid
     */
    @Override
    public boolean isValid(final String code) {
        /* inline block */
        return code != null; // trailing note
    }
}
`;

describe("extractJavadoc", () => {
  const blocks = extractJavadoc(SOURCE);

  it("finds each Javadoc block with the declaration it documents", () => {
    expect(blocks.map((b) => b.declaration)).toEqual(["public class Thing", "public boolean isValid(final String code)"]);
  });

  it("strips the comment markers and line stars", () => {
    expect(blocks[0]?.text).toBe("Validates things.");
    expect(blocks[1]?.text).toContain("Returns {@code true} when the code is valid.");
    expect(blocks[1]?.text).not.toContain("*");
  });

  it("reports the starting line", () => {
    expect(blocks[0]?.line).toBe(7);
  });

  it("renders blocks with their declarations", () => {
    expect(renderJavadoc(blocks)).toContain("Javadoc of public class Thing\nValidates things.");
  });
});

describe("extractSourceComments", () => {
  const comments = extractSourceComments(SOURCE);

  it("keeps ordinary comments and drops the license header and Javadoc", () => {
    expect(comments.map((c) => c.text)).toEqual(["not a Javadoc: a plain note", "inline block", "trailing note"]);
  });

  it("ignores // inside a string literal", () => {
    expect(renderComments(comments)).not.toContain("example.invalid");
  });
});
