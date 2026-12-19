/**
 * Copies a finished campaign state to a new name, for a guarded post-run revalidation:
 *
 *   npx tsx scripts/postrun-copy.ts --from <state name> --to <new name>
 *
 * Both are names inside the work root (GRAVEYARD_WORK_ROOT, default .work). The source is only read; the target must not
 * exist. Top-level directories named verify-* are not copied (nested ones are); the marker lists them. POST-RUN-COPY.json is written into the copy: it is what
 * `gatekeeper --revalidate-class` requires of a state directory.
 *
 * Exit codes: 0 copied, 2 usage or refusal.
 */
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { workRoot } from "../src/fs/workspace.js";
import { copyFinishedState } from "../src/gatekeeper/postrun-copy.js";

const USAGE = "usage: postrun-copy --from <state name> --to <new name>";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { from: { type: "string" }, to: { type: "string" } }, strict: true });
  if (values.from === undefined || values.to === undefined) {
    console.error(USAGE);
    return 2;
  }
  const result = copyFinishedState({ workRoot: workRoot(), from: values.from, to: values.to });
  console.log(`Copied ${result.sourceDir} to ${result.targetDir}`);
  console.log(JSON.stringify(result.marker, null, 2));
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}
