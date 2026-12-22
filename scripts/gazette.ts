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
 * --publish-dir <repo-relative dir> and --manifest <repo-relative file> (both, or neither) make a PUBLISHED EDITION: the
 * pages are written into the publish directory (not --out) and every certificate is looked up in the manifest (a JSON
 * array with the certificate_id of each certificate directory). A certificate whose complete copy is in the repository
 * (certificates/<state name>/<dir>/certificate.json with the same id) is linked there and replayed with
 * `verify-certificate.ts <state name>/<dir> --expect-id <id>`; every other one is shown by its full id with a link to
 * the manifest and no replay command. A certificate the manifest does not list is an error (exit 2). The state name
 * is the --state name. Without these options the output is unchanged.
 *
 * --state, --out and --baseline are names inside the work root (GRAVEYARD_WORK_ROOT, default .work), never free
 * paths. The pages (gazette.html and gazette.md) are written to the state directory, or to --out, from the state's
 * ledgers, run.jsonl, certificates and optional gatekeeper/summary.json only. --feature names the certificate (id,
 * id prefix or item id) for the "Featured case" box; the default prefers a final ISINValidator case, then the first accepted certificate.
 * --baseline gives the baseline mutations.xml when the campaign used a file, so the survivors and uncovered
 * mutations can be counted.
 *
 * --notify opts into private Discord configuration after both writes. Delivery never changes the exit code.
 * Exit codes: 0 written, 2 usage or data error.
 */
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { generateGazette } from "../src/gazette/generate.js";
import { notifyMorning } from "../src/gazette/notify.js";
import { readBaselineFile } from "../src/pipeline/baseline-step.js";

const USAGE = "usage: gazette --state <name> [--notify] [--crew-exit <n> --gate-exit <n>] [--out <name>] [--feature <certificate id>] [--baseline <name>] [--gatekeeper-summary <name>] [--publish-dir <dir> --manifest <file>]";

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/** A repo-relative path, resolved inside the repository; null when it is absolute, empty or leaves the repository. */
function inRepository(root: string, path: string): string | null {
  if (path === "" || isAbsolute(path)) return null;
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : resolved;
}

async function run(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { notify: { type: "boolean" }, "crew-exit": { type: "string" }, "gate-exit": { type: "string" }, state: { type: "string" }, out: { type: "string" }, feature: { type: "string" }, baseline: { type: "string" }, "gatekeeper-summary": { type: "string" }, "publish-dir": { type: "string" }, manifest: { type: "string" } },
    strict: true,
  });
  if (values.state === undefined) {
    console.error(USAGE);
    return 2;
  }
  if ((values["publish-dir"] === undefined) !== (values.manifest === undefined)) {
    console.error("--publish-dir and --manifest go together.");
    console.error(USAGE);
    return 2;
  }
  const repo = repositoryRoot();
  const publishDir = values["publish-dir"] === undefined ? null : inRepository(repo, values["publish-dir"]);
  const manifestFile = values.manifest === undefined ? null : inRepository(repo, values.manifest);
  if ((values["publish-dir"] !== undefined && publishDir === null) || (values.manifest !== undefined && manifestFile === null)) {
    console.error("--publish-dir and --manifest must be non-empty paths inside the repository, relative to its root.");
    return 2;
  }
  if (publishDir !== null && values.out !== undefined) {
    console.error("--publish-dir replaces --out; give one of them.");
    return 2;
  }
  const root = workRoot();
  const stateDir = resolveInWorkspace(root, values.state);
  const crew = values["crew-exit"];
  const gate = values["gate-exit"];
  if ((crew !== undefined || gate !== undefined) && (!/^[01]$/.test(crew ?? "") || !/^\d{1,3}$/.test(gate ?? ""))) {
    throw new Error("Supply both --crew-exit (0 or 1) and --gate-exit (numeric).");
  }
  const written = generateGazette({
    ...(crew === undefined ? {} : { completion: { crew: Number(crew), gate: Number(gate) } }),
    stateDir,
    stateName: values.state,
    ...(publishDir === null || manifestFile === null ? {} : { outDir: publishDir, publish: { repoRoot: repo, manifestFile } }),
    ...(values.out === undefined ? {} : { outDir: resolveInWorkspace(root, values.out) }),
    ...(values.feature === undefined ? {} : { feature: values.feature }),
    ...(values["gatekeeper-summary"] === undefined ? {} : { gatekeeperSummary: values["gatekeeper-summary"] }),
    ...(values.baseline === undefined ? {} : { baselineXml: readBaselineFile(root, values.baseline) }),
  });
  console.log(`Wrote ${written.html}`);
  console.log(`Wrote ${written.markdown}`);
  if (values.notify) console.log(`Gazette delivery: ${await notifyMorning(stateDir, written.brief)}`);
  return 0;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}
