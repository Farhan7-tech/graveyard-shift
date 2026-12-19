/**
 * Writes a sanitized copy of a raw run.jsonl for publication, and a Markdown report of what was replaced:
 *
 *   npx tsx scripts/sanitize-run-log.ts --in <raw run.jsonl> --out <sanitized file> --report <report.md>
 *
 * The raw log is only read. Absolute home paths become <HOME>, private host names (ip-10-0-0-1) become <HOST>. A string
 * that looks like a credential (sk-ant-..., ghp_/gho_/ghs_/github_pat_..., Bearer tokens, AWS keys) makes the script
 * fail without writing anything. Every line stays valid JSON and the record count is unchanged. --out and --report must
 * not exist.
 *
 * Exit codes: 0 written, 1 refused (credential found, invalid log, existing output), 2 usage error.
 */
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { sanitizeRunLogFile, SanitizeError } from "./lib/run-log-sanitize.js";

const USAGE = "usage: sanitize-run-log --in <file> --out <file> --report <file>";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { in: { type: "string" }, out: { type: "string" }, report: { type: "string" } }, strict: true });
  if (values.in === undefined || values.out === undefined || values.report === undefined) {
    console.error(USAGE);
    return 2;
  }
  try {
    const result = sanitizeRunLogFile({ inPath: values.in, outPath: values.out, reportPath: values.report });
    const total = result.rules.reduce((sum, rule) => sum + rule.replacements, 0);
    console.log(`Sanitized ${result.recordsOut} record(s), ${total} replacement(s).`);
    console.log(`input sha256  ${result.inputSha256}`);
    console.log(`output sha256 ${result.outputSha256}`);
    return 0;
  } catch (error) {
    if (!(error instanceof SanitizeError)) throw error;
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
