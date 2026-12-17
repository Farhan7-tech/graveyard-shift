/**
 * Orders strings by UTF-16 code unit, the same order as the default `Array.prototype.sort()`.
 * Unlike `localeCompare` it does not depend on the machine's locale, so hashes and ids built from
 * sorted text are identical on every machine. Returns 0 only for equal strings.
 */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}
