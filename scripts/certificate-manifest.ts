/**
 * Writes a JSON manifest of the certificates of a finished campaign state (read-only on the state):
 *
 *   npx tsx scripts/certificate-manifest.ts --state <name> --out <file>
 *
 * One entry per directory below <state>/certificates, sorted by dir: certificate id, provisional flag, cluster class and
 * method, final candidate commit, claimed and additional kill keys, artifact count and bytes, sha256 of certificate.json,
 * the id it supersedes (from the certificate.reissued events of run.jsonl) and the external block (status, head, PR).
 * --state is a name inside the work root (GRAVEYARD_WORK_ROOT, default .work). --out must not exist.
 *
 * Exit codes: 0 written, 1 refused, 2 usage error.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { redactSecrets } from "../src/env.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { certificateManifest } from "./lib/certificate-manifest.js";

const USAGE = "usage: certificate-manifest --state <name> --out <file>";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { state: { type: "string" }, out: { type: "string" } }, strict: true });
  if (values.state === undefined || values.out === undefined) {
    console.error(USAGE);
    return 2;
  }
  const stateDir = resolveInWorkspace(workRoot(), values.state);
  const out = resolve(values.out);
  if (!existsSync(stateDir)) {
    console.error(`The state ${values.state} does not exist in the work root.`);
    return 1;
  }
  if (existsSync(out)) {
    console.error(`${values.out} already exists; the manifest never overwrites anything.`);
    return 1;
  }
  const entries = certificateManifest(stateDir);
  writeJsonAtomic(out, entries);
  const incomplete = entries.filter((e) => e.problem !== undefined).length;
  console.log(`Wrote ${entries.length} certificate entr${entries.length === 1 ? "y" : "ies"}${incomplete > 0 ? ` (${incomplete} without a usable certificate.json)` : ""}.`);
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  console.error(USAGE);
  process.exitCode = 2;
}
