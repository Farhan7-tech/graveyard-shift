/**
 * RFC 8785 (JSON Canonicalization Scheme) for the value types the certificate uses: null, booleans,
 * finite numbers, strings, arrays and plain objects.
 *
 * - Strings and numbers are serialized exactly as ECMAScript `JSON.stringify` does, which is what the
 *   RFC prescribes (shortest round-trip number text, "1e+21" exponent form, no escaping above U+001F
 *   except for quote and backslash, lowercase `\u00xx` for the other control characters).
 * - Object members are sorted by the UTF-16 code units of their names.
 * - Anything that has no canonical form is rejected instead of being skipped: `undefined`, functions,
 *   symbols, bigint, NaN, the infinities, lone surrogates and class instances.
 */
import { compareCodeUnits } from "../compare.js";

/** A value that has a canonical form. */
export type JcsValue =
  | null
  | boolean
  | number
  | string
  | readonly JcsValue[]
  | { readonly [key: string]: JcsValue };

export class JcsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JcsError";
  }
}

/** True when `text` holds no unpaired UTF-16 surrogate (RFC 8785 requires well-formed strings). */
function isWellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function canonicalString(text: string, where: string): string {
  if (!isWellFormed(text)) {
    throw new JcsError(`${where}: string holds an unpaired surrogate and has no canonical form`);
  }
  return JSON.stringify(text);
}

function canonicalNumber(value: number, where: string): string {
  if (!Number.isFinite(value)) {
    throw new JcsError(`${where}: ${String(value)} has no canonical JSON form`);
  }
  // JSON.stringify prints -0 as "0", as RFC 8785 requires.
  return JSON.stringify(value);
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalObject(value: object, where: string): string {
  if (!isPlainObject(value)) {
    throw new JcsError(`${where}: only plain objects have a canonical form`);
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort(compareCodeUnits)
    .map((key) => `${canonicalString(key, `${where} key`)}:${canonicalAt(record[key], `${where}.${key}`)}`);
  return `{${members.join(",")}}`;
}

function canonicalAt(value: unknown, where: string): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return canonicalNumber(value, where);
    case "string":
      return canonicalString(value, where);
    case "object":
      return Array.isArray(value)
        ? `[${value.map((item: unknown, i) => canonicalAt(item, `${where}[${i}]`)).join(",")}]`
        : canonicalObject(value, where);
    default:
      throw new JcsError(`${where}: a ${typeof value} has no canonical JSON form`);
  }
}

/** The RFC 8785 canonical text of `value`. Throws {@link JcsError} when a value has no canonical form. */
export function canonicalize(value: unknown): string {
  return canonicalAt(value, "$");
}
