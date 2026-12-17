import { describe, expect, it } from "vitest";
import { canonicalize, JcsError } from "../../src/certificate/jcs.js";

describe("canonicalize: RFC 8785 numbers (Appendix B)", () => {
  const cases: ReadonlyArray<readonly [number, string]> = [
    [0, "0"],
    [-0, "0"],
    [1, "1"],
    [-1, "-1"],
    [10.5, "10.5"],
    [4.5, "4.5"],
    [2e-3, "0.002"],
    [0.000001, "0.000001"],
    [1e-7, "1e-7"],
    [1e21, "1e+21"],
    [1e22, "1e+22"],
    [123456789012345680000, "123456789012345680000"],
    [5e-324, "5e-324"],
    [1.7976931348623157e308, "1.7976931348623157e+308"],
    [9007199254740992, "9007199254740992"],
    [9007199254740991, "9007199254740991"],
    [333333333.33333329, "333333333.3333333"],
    [-9007199254740992, "-9007199254740992"],
  ];
  it.each(cases)("prints %s as %s", (input, expected) => {
    expect(canonicalize(input)).toBe(expected);
  });

  it("rejects NaN and the infinities", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => canonicalize(bad)).toThrow(JcsError);
    }
  });
});

describe("canonicalize: RFC 8785 strings (section 3.2.2.2)", () => {
  it("escapes only quote, backslash and control characters", () => {
    const input = "\u20ac$\u000f\u000aA'\u0042\u0022\u005c\\\"/";
    expect(canonicalize(input)).toBe(String.raw`"€$\u000f\nA'B\"\\\\\"/"`);
  });

  it("keeps U+007F, U+0080 and astral characters literal and uses short escapes where JSON has them", () => {
    expect(canonicalize("\u007f\u0080\ud83d\ude00")).toBe('"\u007f\u0080\ud83d\ude00"');
    expect(canonicalize("\b\f\n\r\t")).toBe(String.raw`"\b\f\n\r\t"`);
  });

  it("rejects a lone surrogate, in a value and in a key", () => {
    expect(() => canonicalize("\ud800")).toThrow(JcsError);
    expect(() => canonicalize("\udc00x")).toThrow(JcsError);
    expect(() => canonicalize({ "\ud800": 1 })).toThrow(JcsError);
  });
});

describe("canonicalize: structure", () => {
  it("sorts members by UTF-16 code units (RFC section 3.2.3 example)", () => {
    const value = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };
    expect(canonicalize(value)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis",' +
        '"\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it("gives the same text whatever the insertion order, at every depth", () => {
    const a = { b: [1, { y: 1, x: 2 }], a: null, c: true };
    const b = { c: true, a: null, b: [1, { x: 2, y: 1 }] };
    expect(canonicalize(a)).toBe(canonicalize(b));
    expect(canonicalize(a)).toBe('{"a":null,"b":[1,{"x":2,"y":1}],"c":true}');
  });

  it("keeps array order and has no insignificant whitespace", () => {
    expect(canonicalize([3, 1, 2, "x", [], {}])).toBe('[3,1,2,"x",[],{}]');
  });

  it("rejects values with no canonical form instead of dropping them", () => {
    expect(() => canonicalize({ a: undefined })).toThrow(JcsError);
    expect(() => canonicalize([() => 1])).toThrow(JcsError);
    expect(() => canonicalize(1n)).toThrow(JcsError);
    expect(() => canonicalize(Symbol("s"))).toThrow(JcsError);
    expect(() => canonicalize(new Date(0))).toThrow(JcsError);
    expect(() => canonicalize(new Map())).toThrow(JcsError);
  });
});
