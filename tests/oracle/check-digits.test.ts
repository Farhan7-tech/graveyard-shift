import { describe, expect, it } from "vitest";
import {
  SCHEMES,
  SCHEME_IDS,
  computeCheck,
  explainLiteral,
  isValidCode,
  schemeById,
  type SchemeId,
} from "../../src/oracle/check-digits.js";

interface Example {
  readonly scheme: SchemeId;
  /** Published valid codes. */
  readonly valid: readonly string[];
}

// Examples published in the standards' articles and on the issuers' sites.
const EXAMPLES: readonly Example[] = [
  { scheme: "isin", valid: ["US0378331005", "AU0000XVGZA3", "GB0002634946", "US5949181045"] },
  { scheme: "iban", valid: ["GB82WEST12345698765432", "DE89370400440532013000", "FR1420041010050500013M02606", "NL91ABNA0417164300"] },
  { scheme: "issn", valid: ["0378-5955", "2049-3630", "1050-124X", "03785955"] },
  { scheme: "isbn10", valid: ["0306406152", "080442957X", "0140449116"] },
  { scheme: "isbn13", valid: ["9780306406157", "9783161484100", "9780439023481"] },
  { scheme: "ean13", valid: ["4006381333931", "5901234123457", "9780306406157"] },
  { scheme: "luhn", valid: ["79927398713", "4111111111111111", "49927398716"] },
  { scheme: "creditcard", valid: ["4111111111111111", "5500005555555559", "378282246310005", "6011111111111117"] },
  { scheme: "cusip", valid: ["037833100", "17275R102", "38259P508", "594918104"] },
  { scheme: "sedol", valid: ["0263494", "B0YBKJ7", "0540528"] },
  { scheme: "cas", valid: ["7732-18-5", "64-17-5", "58-08-2", "50-00-0"] },
  { scheme: "ec", valid: ["200-001-8", "231-635-3", "231-791-2"] },
  { scheme: "aba", valid: ["011000015", "021000021", "026009593", "121000358"] },
  { scheme: "verhoeff", valid: ["123451", "1428570"] },
];

describe("check-digit schemes", () => {
  it("covers every scheme id exactly once", () => {
    expect(SCHEMES.map((s) => s.id)).toEqual([...SCHEME_IDS]);
    expect(EXAMPLES.map((e) => e.scheme)).toEqual([...SCHEME_IDS]);
  });

  for (const example of EXAMPLES) {
    describe(example.scheme, () => {
      const scheme = schemeById(example.scheme);

      it.each(example.valid)("accepts the published code %s", (code) => {
        expect(scheme.valid(code)).toBe(true);
      });

      it.each(example.valid)("recomputes the check of %s from its body", (code) => {
        const parts = scheme.split(code);
        expect(parts).not.toBeNull();
        expect(scheme.compute(parts?.body ?? "")).toBe(parts?.check);
      });

      it("rejects every single-character change of the last check character", () => {
        const code = example.valid[0] ?? "";
        const parts = scheme.split(code);
        expect(parts).not.toBeNull();
        const alphabet = "0123456789";
        let rejected = 0;
        for (const wrong of alphabet) {
          if (wrong === parts?.check) continue;
          const mutated = scheme.join(parts?.body ?? "", wrong);
          expect(scheme.valid(mutated)).toBe(false);
          rejected += 1;
        }
        expect(rejected).toBeGreaterThan(0);
      });

      it("rejects an empty string and text of the wrong shape", () => {
        expect(scheme.valid("")).toBe(false);
        expect(scheme.valid("not a code")).toBe(false);
      });
    });
  }
});

describe("scheme specifics", () => {
  it("computes the published check characters", () => {
    expect(computeCheck("luhn", "7992739871")).toBe("3");
    expect(computeCheck("isin", "US037833100")).toBe("5");
    expect(computeCheck("iban", "GBWEST12345698765432")).toBe("82");
    expect(computeCheck("issn", "1050-124")).toBe("X");
    expect(computeCheck("isbn10", "080442957")).toBe("X");
    expect(computeCheck("isbn13", "978030640615")).toBe("7");
    expect(computeCheck("cusip", "03783310")).toBe("0");
    expect(computeCheck("sedol", "026349")).toBe("4");
    expect(computeCheck("cas", "7732-18")).toBe("5");
    expect(computeCheck("ec", "200-001")).toBe("8");
    expect(computeCheck("aba", "01100001")).toBe("5");
    expect(computeCheck("verhoeff", "236")).toBe("3");
    expect(computeCheck("verhoeff", "12345")).toBe("1");
    expect(computeCheck("verhoeff", "142857")).toBe("0");
  });

  it("returns null for a malformed body and for an EC body with no valid check", () => {
    expect(computeCheck("isbn10", "12345")).toBeNull();
    expect(computeCheck("iban", "12WEST")).toBeNull();
    expect(computeCheck("ec", "abc-def")).toBeNull();
    expect(computeCheck("ec", "000-005")).toBe("8");
    expect(computeCheck("ec", "010-000")).toBe("2");
    expect(computeCheck("ec", "000-0A0")).toBeNull();
  });

  it("finds an EC body whose remainder is 10 and gives it no check character", () => {
    // Digit 5 in position 2 gives a weighted sum of 10, so the remainder is 10 and no check character exists.
    expect(computeCheck("ec", "050-000")).toBeNull();
    expect(isValidCode("ec", "050-000-0")).toBe(false);
  });

  it("requires the ISBN-13 prefix and the right lengths", () => {
    expect(isValidCode("isbn13", "9780306406157")).toBe(true);
    expect(isValidCode("isbn13", "4006381333931")).toBe(false);
    expect(isValidCode("ean13", "978030640615")).toBe(false);
    expect(isValidCode("creditcard", "4111111")).toBe(false);
  });

  it("does not accept vowels in a SEDOL or lower-case letters in an ISIN", () => {
    expect(computeCheck("sedol", "0A6349")).toBeNull();
    expect(isValidCode("isin", "us0378331005")).toBe(false);
  });

  it("applies the ISIN letter expansion before the Luhn step", () => {
    // AU0000XVGZA3: X=33, V=31, G=16, Z=35, A=10 expand to two digits each.
    expect(isValidCode("isin", "AU0000XVGZA3")).toBe(true);
    expect(isValidCode("isin", "AU0000XVGZA4")).toBe(false);
  });

  it("detects Verhoeff transpositions that Luhn would miss", () => {
    expect(isValidCode("verhoeff", "2363")).toBe(true);
    expect(isValidCode("verhoeff", "2633")).toBe(false);
    expect(isValidCode("verhoeff", "3263")).toBe(false);
  });

  it("detects a single changed digit in an IBAN", () => {
    expect(isValidCode("iban", "GB82WEST12345698765432")).toBe(true);
    expect(isValidCode("iban", "GB82WEST12345698765433")).toBe(false);
    expect(isValidCode("iban", "GB83WEST12345698765432")).toBe(false);
  });
});

describe("explainLiteral", () => {
  it("names the scheme a valid literal satisfies", () => {
    const result = explainLiteral("0306406152");
    expect(result.satisfies).toContain("isbn10");
    expect(result.failsChecksum).not.toContain("isbn10");
  });

  it("reports a checksum failure and the correct check character", () => {
    const result = explainLiteral("US0378331006");
    const finding = result.findings.find((f) => f.scheme === "isin");
    expect(finding?.valid).toBe(false);
    expect(finding?.expectedCheck).toBe("5");
    expect(finding?.corrected).toBe("US0378331005");
    expect(result.failsChecksum).toContain("isin");
    expect(result.summary).toContain("fails isin");
  });

  it("corrects the IBAN check digits in the middle of the code", () => {
    const result = explainLiteral("GB00WEST12345698765432");
    const finding = result.findings.find((f) => f.scheme === "iban");
    expect(finding?.expectedCheck).toBe("82");
    expect(finding?.corrected).toBe("GB82WEST12345698765432");
  });

  it("normalises separators and says so", () => {
    const result = explainLiteral("0-306-40615-2");
    const finding = result.findings.find((f) => f.scheme === "isbn10");
    expect(finding?.valid).toBe(true);
    expect(finding?.candidate).toBe("0306406152");
    expect(finding?.note).toMatch(/normalised/);
  });

  it("finds nothing for text that fits no scheme", () => {
    const result = explainLiteral("hello world");
    expect(result.findings).toEqual([]);
    expect(result.summary).toMatch(/No check-digit scheme/);
  });

  it("notes when no check character exists", () => {
    const result = explainLiteral("050-000-3");
    const finding = result.findings.find((f) => f.scheme === "ec");
    expect(finding?.valid).toBe(false);
    expect(finding?.expectedCheck).toBeNull();
    expect(finding?.note).toMatch(/no check character/);
  });
});
