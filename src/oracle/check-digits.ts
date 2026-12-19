/**
 * Independent check-digit oracle. Every scheme is written from its public definition (ISO 6166, ISO 13616,
 * ISO 3297, ISO 2108, GS1, ISO/IEC 7812, the CUSIP, SEDOL and CAS descriptions, the EINECS rule, the ABA
 * routing rule and Verhoeff's dihedral-group construction). Nothing here reads or imitates the target code,
 * so an agent can use it to tell "this input fails for a checksum reason" from "this input fails for the
 * reason under test".
 *
 * Contract of every scheme:
 *  - `compute(body)` returns the check characters for a well-formed body, or `null` when the body is
 *    malformed or no valid check character exists (an EC number whose remainder is 10).
 *  - `valid(code)` is strict: no separators other than those that belong to the format, upper-case letters.
 */

export const SCHEME_IDS = [
  "isin",
  "iban",
  "issn",
  "isbn10",
  "isbn13",
  "ean13",
  "luhn",
  "creditcard",
  "cusip",
  "sedol",
  "cas",
  "ec",
  "aba",
  "verhoeff",
] as const;
export type SchemeId = (typeof SCHEME_IDS)[number];

export interface CheckParts {
  readonly body: string;
  readonly check: string;
}

export interface CheckScheme {
  readonly id: SchemeId;
  readonly label: string;
  compute(body: string): string | null;
  valid(code: string): boolean;
  /** Splits a code of the right shape into body and check characters; null when the shape does not fit. */
  split(code: string): CheckParts | null;
  /** Puts check characters back into a body (inverse of `split`). */
  join(body: string, check: string): string;
  /** Normalises separators and case for explanation purposes. */
  canonicalize(text: string): string;
}

// ---------------------------------------------------------------------------------------------
// Shared arithmetic
// ---------------------------------------------------------------------------------------------

/** Value of one character in the alphanumeric schemes: 0-9 stay, A=10 ... Z=35. */
function alnumValue(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 48 && code <= 57) return code - 48;
  return code - 65 + 10;
}

/** Each character replaced by its decimal value (letters become two digits). */
function expandToDigits(text: string): string {
  let out = "";
  for (const char of text) out += String(alnumValue(char));
  return out;
}

function digitList(text: string): number[] {
  return [...text].map((c) => (c.codePointAt(0) ?? 0) - 48);
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

/** Sum of the digits of a non-negative integer. */
function digitSum(n: number): number {
  return sum(digitList(String(n)));
}

function lastDigitComplement(total: number): number {
  return (10 - (total % 10)) % 10;
}

/** Luhn: the body's rightmost digit is doubled because the check digit will sit to its right. */
function luhnCheckDigit(digits: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const d = digits[digits.length - 1 - i] ?? 0;
    total += i % 2 === 0 ? digitSum(d * 2) : d;
  }
  return lastDigitComplement(total);
}

function luhnValid(digits: readonly number[]): boolean {
  let total = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const d = digits[digits.length - 1 - i] ?? 0;
    total += i % 2 === 1 ? digitSum(d * 2) : d;
  }
  return total % 10 === 0;
}

/** Remainder modulo 97 of a long decimal string, digit by digit. */
function mod97(decimal: string): number {
  let remainder = 0;
  for (const char of decimal) remainder = (remainder * 10 + ((char.codePointAt(0) ?? 0) - 48)) % 97;
  return remainder;
}

function weightedSum(digits: readonly number[], weights: readonly number[]): number {
  return digits.reduce((acc, d, i) => acc + d * (weights[i] ?? 0), 0);
}

function stripSeparators(text: string): string {
  return text.replace(/[\s-]/g, "");
}

function plainSplit(code: string, pattern: RegExp, checkLength = 1): CheckParts | null {
  if (!pattern.test(code)) return null;
  return { body: code.slice(0, code.length - checkLength), check: code.slice(code.length - checkLength) };
}

function appendJoin(body: string, check: string): string {
  return body + check;
}

// ---------------------------------------------------------------------------------------------
// Schemes
// ---------------------------------------------------------------------------------------------

function luhnLike(
  id: SchemeId,
  label: string,
  shape: RegExp,
  expand: (text: string) => string = (t) => t,
  bodyShape: RegExp = /^\d+$/,
): CheckScheme {
  return {
    id,
    label,
    compute: (body) => (bodyShape.test(body) ? String(luhnCheckDigit(digitList(expand(body)))) : null),
    valid: (code) => shape.test(code) && luhnValid(digitList(expand(code))),
    split: (code) => plainSplit(code, shape),
    join: appendJoin,
    canonicalize: (text) => (id === "isin" ? text.replace(/\s/g, "").toUpperCase() : stripSeparators(text)),
  };
}

const ISIN = luhnLike("isin", "ISIN (ISO 6166)", /^[A-Z]{2}[A-Z0-9]{9}\d$/, expandToDigits, /^[A-Z]{2}[A-Z0-9]{9}$/);
const LUHN = luhnLike("luhn", "Luhn mod-10", /^\d{6,}$/);
const CREDIT_CARD = luhnLike("creditcard", "Payment card number (ISO/IEC 7812, Luhn)", /^\d{12,19}$/);

const IBAN: CheckScheme = {
  id: "iban",
  label: "IBAN (ISO 13616, mod 97-10)",
  compute: (body) => {
    if (!/^[A-Z]{2}[A-Z0-9]{11,30}$/.test(body)) return null;
    const rearranged = `${body.slice(2)}${body.slice(0, 2)}00`;
    return String(98 - mod97(expandToDigits(rearranged))).padStart(2, "0");
  },
  valid: (code) => {
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(code)) return false;
    return mod97(expandToDigits(`${code.slice(4)}${code.slice(0, 4)}`)) === 1;
  },
  split: (code) =>
    /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(code)
      ? { body: code.slice(0, 2) + code.slice(4), check: code.slice(2, 4) }
      : null,
  join: (body, check) => body.slice(0, 2) + check + body.slice(2),
  canonicalize: (text) => text.replace(/\s/g, "").toUpperCase(),
};

const ISSN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2];

function mod11Check(total: number): string | null {
  const r = (11 - (total % 11)) % 11;
  return r === 10 ? "X" : String(r);
}

const ISSN: CheckScheme = {
  id: "issn",
  label: "ISSN (ISO 3297, mod 11)",
  compute: (body) => {
    if (!/^\d{4}-?\d{3}$/.test(body)) return null;
    return mod11Check(weightedSum(digitList(body.replace("-", "")), ISSN_WEIGHTS));
  },
  valid: (code) => {
    if (!/^\d{4}-?\d{3}[\dX]$/.test(code)) return false;
    const plain = code.replace("-", "");
    const expected = mod11Check(weightedSum(digitList(plain.slice(0, 7)), ISSN_WEIGHTS));
    return plain.slice(7) === expected;
  },
  split: (code) => plainSplit(code, /^\d{4}-?\d{3}[\dX]$/),
  join: appendJoin,
  canonicalize: (text) => text.replace(/\s/g, "").toUpperCase(),
};

const ISBN10_WEIGHTS = [10, 9, 8, 7, 6, 5, 4, 3, 2];

const ISBN10: CheckScheme = {
  id: "isbn10",
  label: "ISBN-10 (ISO 2108, mod 11)",
  compute: (body) => (/^\d{9}$/.test(body) ? mod11Check(weightedSum(digitList(body), ISBN10_WEIGHTS)) : null),
  valid: (code) => {
    if (!/^\d{9}[\dX]$/.test(code)) return false;
    const expected = mod11Check(weightedSum(digitList(code.slice(0, 9)), ISBN10_WEIGHTS));
    return code.slice(9) === expected;
  },
  split: (code) => plainSplit(code, /^\d{9}[\dX]$/),
  join: appendJoin,
  canonicalize: (text) => stripSeparators(text).toUpperCase(),
};

const EAN_WEIGHTS = [1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3];

function eanCheck(body: string): string {
  return String(lastDigitComplement(weightedSum(digitList(body), EAN_WEIGHTS)));
}

function eanScheme(id: SchemeId, label: string, bodyShape: RegExp, codeShape: RegExp): CheckScheme {
  return {
    id,
    label,
    compute: (body) => (bodyShape.test(body) ? eanCheck(body) : null),
    valid: (code) => codeShape.test(code) && code.slice(12) === eanCheck(code.slice(0, 12)),
    split: (code) => plainSplit(code, codeShape),
    join: appendJoin,
    canonicalize: stripSeparators,
  };
}

const EAN13 = eanScheme("ean13", "EAN-13 (GS1)", /^\d{12}$/, /^\d{13}$/);
const ISBN13 = eanScheme("isbn13", "ISBN-13 (EAN-13 with prefix 978 or 979)", /^97[89]\d{9}$/, /^97[89]\d{10}$/);

function cusipValue(char: string): number {
  if (char === "*") return 36;
  if (char === "@") return 37;
  if (char === "#") return 38;
  return alnumValue(char);
}

function cusipCheck(body: string): string {
  let total = 0;
  [...body].forEach((char, index) => {
    const value = cusipValue(char);
    total += digitSum(index % 2 === 1 ? value * 2 : value);
  });
  return String(lastDigitComplement(total));
}

const CUSIP: CheckScheme = {
  id: "cusip",
  label: "CUSIP",
  compute: (body) => (/^[0-9A-Z*@#]{8}$/.test(body) ? cusipCheck(body) : null),
  valid: (code) => /^[0-9A-Z*@#]{8}\d$/.test(code) && code.slice(8) === cusipCheck(code.slice(0, 8)),
  split: (code) => plainSplit(code, /^[0-9A-Z*@#]{8}\d$/),
  join: appendJoin,
  canonicalize: (text) => text.replace(/\s/g, "").toUpperCase(),
};

const SEDOL_WEIGHTS = [1, 3, 1, 7, 3, 9];
const SEDOL_BODY = /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}$/;

function sedolCheck(body: string): string {
  const values = [...body].map(alnumValue);
  return String(lastDigitComplement(weightedSum(values, SEDOL_WEIGHTS)));
}

const SEDOL: CheckScheme = {
  id: "sedol",
  label: "SEDOL",
  compute: (body) => (SEDOL_BODY.test(body) ? sedolCheck(body) : null),
  valid: (code) => /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}\d$/.test(code) && code.slice(6) === sedolCheck(code.slice(0, 6)),
  split: (code) => plainSplit(code, /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}\d$/),
  join: appendJoin,
  canonicalize: (text) => text.replace(/\s/g, "").toUpperCase(),
};

/** CAS: digits of the two leading groups weighted 1, 2, 3 ... from the right, sum modulo 10. */
function casCheck(body: string): string {
  const digits = digitList(body.replaceAll("-", "")).reverse();
  return String(weightedSum(digits, digits.map((_, i) => i + 1)) % 10);
}

const CAS: CheckScheme = {
  id: "cas",
  label: "CAS Registry Number",
  compute: (body) => (/^\d{2,7}-\d{2}$/.test(body) ? casCheck(body) : null),
  valid: (code) => {
    const parts = plainSplit(code, /^\d{2,7}-\d{2}-\d$/);
    return parts !== null && casCheck(parts.body.slice(0, -1)) === parts.check;
  },
  split: (code) => {
    if (!/^\d{2,7}-\d{2}-\d$/.test(code)) return null;
    return { body: code.slice(0, -2), check: code.slice(-1) };
  },
  join: (body, check) => `${body}-${check}`,
  canonicalize: (text) => text.replace(/\s/g, ""),
};

const EC_WEIGHTS = [1, 2, 3, 4, 5, 6];

/** EC number: first six digits weighted 1..6 from the left, remainder modulo 11; remainder 10 is never issued. */
function ecCheck(body: string): string | null {
  const r = weightedSum(digitList(body.replace("-", "")), EC_WEIGHTS) % 11;
  return r === 10 ? null : String(r);
}

const EC: CheckScheme = {
  id: "ec",
  label: "EC number (EINECS/ELINCS)",
  compute: (body) => (/^\d{3}-\d{3}$/.test(body) ? ecCheck(body) : null),
  valid: (code) => /^\d{3}-\d{3}-\d$/.test(code) && ecCheck(code.slice(0, 7)) === code.slice(8),
  split: (code) => (/^\d{3}-\d{3}-\d$/.test(code) ? { body: code.slice(0, 7), check: code.slice(8) } : null),
  join: (body, check) => `${body}-${check}`,
  canonicalize: (text) => text.replace(/\s/g, ""),
};

const ABA_WEIGHTS = [3, 7, 1, 3, 7, 1, 3, 7];

const ABA: CheckScheme = {
  id: "aba",
  label: "ABA routing transit number",
  compute: (body) =>
    /^\d{8}$/.test(body) ? String(lastDigitComplement(weightedSum(digitList(body), ABA_WEIGHTS))) : null,
  valid: (code) =>
    /^\d{9}$/.test(code) && weightedSum(digitList(code), [...ABA_WEIGHTS, 1]) % 10 === 0,
  split: (code) => plainSplit(code, /^\d{9}$/),
  join: appendJoin,
  canonicalize: stripSeparators,
};

/** Multiplication table of the dihedral group D5. */
const VERHOEFF_D: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_INV: readonly number[] = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];
const VERHOEFF_P1: readonly number[] = [1, 5, 7, 6, 2, 8, 3, 0, 9, 4];

/** Permutation p^i: the first-row permutation applied i times. */
function verhoeffPermute(position: number, digit: number): number {
  let value = digit;
  for (let i = 0; i < position % 8; i += 1) value = VERHOEFF_P1[value] ?? 0;
  return value;
}

function verhoeffFold(digits: readonly number[], offset: number): number {
  let c = 0;
  const reversed = [...digits].reverse();
  reversed.forEach((digit, index) => {
    c = VERHOEFF_D[c]?.[verhoeffPermute(index + offset, digit)] ?? 0;
  });
  return c;
}

const VERHOEFF: CheckScheme = {
  id: "verhoeff",
  label: "Verhoeff",
  compute: (body) => (/^\d+$/.test(body) ? String(VERHOEFF_INV[verhoeffFold(digitList(body), 1)] ?? 0) : null),
  valid: (code) => /^\d{2,}$/.test(code) && verhoeffFold(digitList(code), 0) === 0,
  split: (code) => plainSplit(code, /^\d{6,}$/),
  join: appendJoin,
  canonicalize: stripSeparators,
};

/** Every scheme, in a fixed order. */
export const SCHEMES: readonly CheckScheme[] = [
  ISIN,
  IBAN,
  ISSN,
  ISBN10,
  ISBN13,
  EAN13,
  LUHN,
  CREDIT_CARD,
  CUSIP,
  SEDOL,
  CAS,
  EC,
  ABA,
  VERHOEFF,
];

export function schemeById(id: SchemeId): CheckScheme {
  const found = SCHEMES.find((s) => s.id === id);
  if (found === undefined) throw new Error(`Unknown check-digit scheme ${id}`);
  return found;
}

export function computeCheck(id: SchemeId, body: string): string | null {
  return schemeById(id).compute(body);
}

export function isValidCode(id: SchemeId, code: string): boolean {
  return schemeById(id).valid(code);
}

// ---------------------------------------------------------------------------------------------
// Explanation of a literal
// ---------------------------------------------------------------------------------------------

export interface SchemeFinding {
  readonly scheme: SchemeId;
  readonly label: string;
  /** The normalised form the finding is about (separators and case may differ from the literal). */
  readonly candidate: string;
  readonly valid: boolean;
  /** The check character(s) the scheme requires for this body; null when none exists. */
  readonly expectedCheck: string | null;
  /** The candidate with the correct check character(s); null when it is already valid or none exists. */
  readonly corrected: string | null;
  readonly note: string | null;
}

export interface LiteralExplanation {
  readonly literal: string;
  readonly findings: readonly SchemeFinding[];
  readonly satisfies: readonly SchemeId[];
  /** Schemes whose shape the literal fits but whose check does not hold. */
  readonly failsChecksum: readonly SchemeId[];
  readonly summary: string;
}

function findingFor(scheme: CheckScheme, literal: string): SchemeFinding | null {
  const candidate = scheme.canonicalize(literal);
  const parts = scheme.split(candidate);
  if (parts === null) return null;
  const valid = scheme.valid(candidate);
  const expectedCheck = scheme.compute(parts.body);
  const normalised = candidate === literal ? null : "separators or case were normalised before checking";
  const noCheck = expectedCheck === null ? "no check character exists for this body" : null;
  return {
    scheme: scheme.id,
    label: scheme.label,
    candidate,
    valid,
    expectedCheck,
    corrected: valid || expectedCheck === null ? null : scheme.join(parts.body, expectedCheck),
    note: noCheck ?? normalised,
  };
}

function describe(findings: readonly SchemeFinding[]): string {
  if (findings.length === 0) return "No check-digit scheme has a shape that fits this literal.";
  const ok = findings.filter((f) => f.valid).map((f) => f.scheme);
  const bad = findings.filter((f) => !f.valid);
  const parts: string[] = [];
  if (ok.length > 0) parts.push(`satisfies ${ok.join(", ")}`);
  for (const f of bad) {
    parts.push(f.expectedCheck === null ? `fails ${f.scheme}` : `fails ${f.scheme} (correct check ${JSON.stringify(f.expectedCheck)})`);
  }
  return parts.join("; ");
}

/**
 * Which schemes the literal's shape fits, whether each check holds, and the correct check character when
 * it does not. A literal that fits no shape returns an empty finding list: its checksum is not in play.
 */
export function explainLiteral(text: string): LiteralExplanation {
  const findings = SCHEMES.map((scheme) => findingFor(scheme, text)).filter((f): f is SchemeFinding => f !== null);
  return {
    literal: text,
    findings,
    satisfies: findings.filter((f) => f.valid).map((f) => f.scheme),
    failsChecksum: findings.filter((f) => !f.valid).map((f) => f.scheme),
    summary: describe(findings),
  };
}
