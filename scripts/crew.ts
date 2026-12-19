/**
 * Entry point of the mutation crew: `npm run crew -- run|status|report ...`. All logic lives in src/pipeline.
 */
import { main } from "../src/pipeline/crew-cli.js";

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
