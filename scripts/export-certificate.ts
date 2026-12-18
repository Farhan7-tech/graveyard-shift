/**
 * Copies one certificate of a finished campaign state into the repository, for publication:
 *
 *   npx tsx scripts/export-certificate.ts --state <name> --certificate <full id> --to certificates/<campaign>/<name>
 *
 * --state is a name inside the work root (GRAVEYARD_WORK_ROOT, default .work). The certificate is found by its full id in
 * <state>/certificates/*\/certificate.json. --to is a directory under certificates/ of this repository and must not exist.
 * The copy is re-hashed (certificate_id = sha256(JCS(body)), every archived artifact) and the export is refused, with the
 * partial copy removed, when anything differs or a file holds an absolute home path or a credential-like string.
 * Prints the replay command that works from a fresh checkout.
 *
 * Exit codes: 0 exported, 1 refused, 2 usage error.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { redactSecrets } from "../src/env.js";
import { workRoot } from "../src/fs/workspace.js";
import { ExportError, exportCertificate, repoRelative } from "./lib/certificate-export.js";

const USAGE = "usage: export-certificate --state <name> --certificate <full id> --to certificates/<campaign>/<name>";

function run(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { state: { type: "string" }, certificate: { type: "string" }, to: { type: "string" } }, strict: true });
  if (values.state === undefined || values.certificate === undefined || values.to === undefined) {
    console.error(USAGE);
    return 2;
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const result = exportCertificate({ workRoot: workRoot(), state: values.state, certificateId: values.certificate, repoRoot, to: values.to });
    console.log(`Exported ${result.files} file(s) to ${repoRelative(repoRoot, result.destinationDir)}; certificate_id and every artifact hash re-checked.`);
    console.log("Replay from a fresh checkout:");
    console.log(`  ${result.replayCommand}`);
    return 0;
  } catch (error) {
    if (!(error instanceof ExportError)) throw error;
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
