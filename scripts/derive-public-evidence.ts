/**
 * Derives a public copy of an archived evidence file; the original is only read:
 *
 *   npx tsx scripts/derive-public-evidence.ts --kind <csp-hash|redact-email> --in <file> --out <file> --record <json file> --original-label <text>
 *
 *   csp-hash      replaces 'unsafe-inline' in the Content-Security-Policy of an archived Gazette page by the sha256 hash of its
 *                 one <style> element, and adds a provenance comment and an unstyled banner.
 *   redact-email  replaces every e-mail address by <redacted-email> and prepends "# " provenance lines.
 *
 * --out and --record must not exist. The record lists every difference and is written after the derivative; before that the
 * differences are undone in memory and must give back the original bytes exactly, or nothing is kept.
 *
 * Exit codes: 0 derived, 1 refused, 2 usage error.
 */
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { DERIVE_KINDS, DeriveError, deriveEvidence, type DeriveKind } from "./lib/derive-public-evidence.js";

const USAGE = "usage: derive-public-evidence --kind <csp-hash|redact-email> --in <file> --out <file> --record <json file> --original-label <text>";

function isKind(value: string): value is DeriveKind {
  return (DERIVE_KINDS as readonly string[]).includes(value);
}

function run(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: [...argv],
    options: { kind: { type: "string" }, in: { type: "string" }, out: { type: "string" }, record: { type: "string" }, "original-label": { type: "string" } },
    strict: true,
  });
  const { kind, in: inPath, out, record, "original-label": label } = values;
  if (kind === undefined || !isKind(kind) || inPath === undefined || out === undefined || record === undefined || label === undefined) {
    console.error(USAGE);
    return 2;
  }
  try {
    const result = deriveEvidence({ kind, inPath, outPath: out, recordPath: record, originalLabel: label });
    console.log(`Derived ${out} (${result.derivativeBytes} bytes, ${result.differences.length} difference(s)); reversible to the original; record written to ${record}.`);
    return 0;
  } catch (error) {
    if (!(error instanceof DeriveError)) throw error;
    console.error(redactSecrets(error.message));
    return 1;
  }
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  console.error(USAGE);
  process.exitCode = 2;
}
