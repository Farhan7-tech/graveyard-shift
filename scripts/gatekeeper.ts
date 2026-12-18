/**
 * Entry point of the Gatekeeper: `npx tsx scripts/gatekeeper.ts --state <name> --target <name> [--class <SimpleName>] [--dry-run]`.
 * All logic lives in src/gatekeeper.
 */
import { main } from "../src/gatekeeper/cli.js";

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
