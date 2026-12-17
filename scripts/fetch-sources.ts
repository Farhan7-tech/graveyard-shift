/**
 * Fetches the public reference texts listed in config/sources.json into <work root>/sources and writes
 * config/sources.lock.json (url, revision, retrieval time, sha256, license). Needs network access.
 *
 *   tsx scripts/fetch-sources.ts            keep texts that already match the lock
 *   tsx scripts/fetch-sources.ts --refresh  fetch everything again
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeFileAtomic } from "../src/fs/atomic.js";
import { workRoot } from "../src/fs/workspace.js";
import { parseSourcesConfig, parseSourcesLock, type SourcesLock } from "../src/sources/config.js";
import { defaultHttpGet } from "../src/sources/fetch.js";
import { fetchAllSources } from "../src/sources/fetch-all.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const CONFIG_PATH = join(repositoryRoot, "config", "sources.json");
const LOCK_PATH = join(repositoryRoot, "config", "sources.lock.json");

function readLock(): SourcesLock | null {
  if (!existsSync(LOCK_PATH)) return null;
  return parseSourcesLock(JSON.parse(readFileSync(LOCK_PATH, "utf8")));
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { refresh: { type: "boolean", default: false } }, strict: true });
  const config = parseSourcesConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
  const lock = await fetchAllSources({
    config,
    existingLock: readLock(),
    workRoot: workRoot(),
    httpGet: defaultHttpGet,
    refresh: values.refresh === true,
    log: (line) => console.log(line),
  });
  writeFileAtomic(LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`wrote ${LOCK_PATH} with ${lock.sources.length} sources`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
