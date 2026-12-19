/**
 * Rebuilds a corrected Gatekeeper summary from the records a campaign left behind:
 *
 *   npx tsx scripts/reconstruct-gatekeeper-summary.ts --state <name> [--out <name inside the state dir>]
 *
 * --state is a name inside the work root (GRAVEYARD_WORK_ROOT, default .work). --out is a name inside the state
 * directory, default gatekeeper/summary.corrected.json. The summary is derived from run.jsonl (the Gatekeeper's
 * decisions), the class state files and the certificate files, keyed by the full class name. Nothing that exists is
 * modified: the script refuses to write over gatekeeper/summary.json or any existing file other than its own previous
 * output, and it never edits run.jsonl, the class files or the certificates.
 *
 * Exit codes: 0 written, 2 usage or data error.
 */
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { CORRECTED_SUMMARY_NAME, reconstructGatekeeperSummary } from "../src/gatekeeper/reconstruct.js";

const USAGE = "usage: reconstruct-gatekeeper-summary --state <name> [--out <name inside the state dir>]";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { state: { type: "string" }, out: { type: "string" } }, strict: true });
  if (values.state === undefined) {
    console.error(USAGE);
    return 2;
  }
  const stateDir = resolveInWorkspace(workRoot(), values.state);
  const outPath = resolveInWorkspace(stateDir, values.out ?? CORRECTED_SUMMARY_NAME);
  const summary = reconstructGatekeeperSummary({ stateDir, outPath, now: new Date() });
  console.log(`Wrote ${outPath}`);
  console.log(`${summary.classes.length} classes, ${summary.discrepancies.length} discrepancies, ${summary.inferred.length} inferred values`);
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}
