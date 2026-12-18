/**
 * Renders the Graveyard Gazette of a campaign state:
 *
 *   npx tsx scripts/gazette.ts --state <name> [--out <name>] [--feature <certificate id>] [--baseline <name>]
 *                              [--gatekeeper-summary <name inside the state dir>]
 *
 * --gatekeeper-summary names a corrected summary written by scripts/reconstruct-gatekeeper-summary.ts (it must say
 * "derived": true). It is used instead of gatekeeper/summary.json and the Gazette is marked as a CORRECTED EDITION;
 * without it the output is the original edition, computed from gatekeeper/summary.json as before.
 *
 * --state, --out and --baseline are names inside the work root (GRAVEYARD_WORK_ROOT, default .work), never free
 * paths. The pages (gazette.html and gazette.md) are written to the state directory, or to --out, from the state's
 * ledgers, run.jsonl, certificates and optional gatekeeper/summary.json only. --feature names the certificate (id,
 * id prefix or item id) for the "Featured case" box; the default is the first accepted test's certificate.
 * --baseline gives the baseline mutations.xml when the campaign used a file, so the survivors and uncovered
 * mutations can be counted.
 *
 * Exit codes: 0 written, 2 usage or data error.
 */
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { generateGazette } from "../src/gazette/generate.js";
import { readBaselineFile } from "../src/pipeline/baseline-step.js";

const USAGE = "usage: gazette --state <name> [--out <name>] [--feature <certificate id>] [--baseline <name>] [--gatekeeper-summary <name>]";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: [...argv],
    options: { state: { type: "string" }, out: { type: "string" }, feature: { type: "string" }, baseline: { type: "string" }, "gatekeeper-summary": { type: "string" } },
    strict: true,
  });
  if (values.state === undefined) {
    console.error(USAGE);
    return 2;
  }
  const root = workRoot();
  const stateDir = resolveInWorkspace(root, values.state);
  const written = generateGazette({
    stateDir,
    stateName: values.state,
    ...(values.out === undefined ? {} : { outDir: resolveInWorkspace(root, values.out) }),
    ...(values.feature === undefined ? {} : { feature: values.feature }),
    ...(values["gatekeeper-summary"] === undefined ? {} : { gatekeeperSummary: values["gatekeeper-summary"] }),
    ...(values.baseline === undefined ? {} : { baselineXml: readBaselineFile(root, values.baseline) }),
  });
  console.log(`Wrote ${written.html}`);
  console.log(`Wrote ${written.markdown}`);
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}
