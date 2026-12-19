import { describe, expect, it } from "vitest";
import { MIN_QUOTE_CHARS, verifyQuote } from "../../src/sources/quote.js";

const JAVADOC = `/**
 * Validate an ISBN code, either ISBN-10
 * or ISBN-13, and optionally convert it.
 *
 * @param code the code to validate
 */
public boolean isValid(String code) {`;

describe("verifyQuote", () => {
  it("finds a quote that wraps across Javadoc lines", () => {
    const hit = verifyQuote({ text: JAVADOC }, "Validate an ISBN code, either ISBN-10 or ISBN-13");
    expect(hit).not.toBeNull();
    expect(hit?.line).toBe(2);
    expect(JAVADOC.slice(hit?.start, hit?.end)).toContain("ISBN-10");
  });

  it("ignores whitespace differences and stars inside the quote", () => {
    const quote = "Validate an ISBN code,   either ISBN-10\n * or ISBN-13,\n * and optionally convert it.";
    expect(verifyQuote({ text: JAVADOC }, quote)).not.toBeNull();
  });

  it("is case sensitive and exact", () => {
    expect(verifyQuote({ text: JAVADOC }, "validate an isbn code, either")).toBeNull();
    expect(verifyQuote({ text: JAVADOC }, "Validate an ISBN code, neither ISBN-10")).toBeNull();
  });

  it("rejects a quote shorter than the minimum after normalisation", () => {
    expect(MIN_QUOTE_CHARS).toBe(12);
    expect(verifyQuote({ text: JAVADOC }, "ISBN code")).toBeNull();
    expect(verifyQuote({ text: JAVADOC }, "ISBN code,")).toBeNull();
    expect(verifyQuote({ text: JAVADOC }, "an ISBN code,")).not.toBeNull();
    expect(verifyQuote({ text: JAVADOC }, "")).toBeNull();
    expect(verifyQuote({ text: JAVADOC }, " * \n * ")).toBeNull();
  });

  it("reports the position and line in the original text", () => {
    const text = "first line\nsecond line has the needle text here\nthird";
    const hit = verifyQuote({ text }, "the needle text here");
    expect(hit).toEqual({ start: text.indexOf("the needle"), end: text.indexOf("here") + 4, line: 2 });
  });

  it("works on plain prose such as a specification", () => {
    const text = "An IPv6 address is\n   represented as eight groups\nof four hexadecimal digits.";
    expect(verifyQuote({ text }, "represented as eight groups of four hexadecimal digits")).not.toBeNull();
  });

  it("does not match across a missing word", () => {
    const text = "The check digit is computed over the first nine digits.";
    expect(verifyQuote({ text }, "check digit is computed over the nine digits")).toBeNull();
  });
});
