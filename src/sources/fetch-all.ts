/**
 * Fetches every configured reference text into `<work root>/sources` and returns the lock describing them.
 * A text that is already stored and still matches the existing lock is kept as it is, so the pinned revision
 * survives a second run; `refresh` fetches everything again.
 */
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../fs/atomic.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { sha256Hex, type SourcesConfig, type SourcesLock, type LockEntry } from "./config.js";
import { fetchText, lockEntryFor, type HttpGet } from "./fetch.js";

export interface FetchAllOptions {
  readonly config: SourcesConfig;
  readonly existingLock: SourcesLock | null;
  readonly workRoot: string;
  readonly httpGet: HttpGet;
  readonly now?: () => Date;
  readonly refresh?: boolean;
  readonly log?: (line: string) => void;
}

function storedMatches(path: string, entry: LockEntry): boolean {
  return existsSync(path) && sha256Hex(readFileSync(path, "utf8")) === entry.sha256;
}

export async function fetchAllSources(options: FetchAllOptions): Promise<SourcesLock> {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const entries: LockEntry[] = [];
  for (const spec of options.config.sources) {
    const path = resolveInWorkspace(options.workRoot, `sources/${spec.id}.txt`);
    const existing = options.existingLock?.sources.find((e) => e.id === spec.id);
    if (options.refresh !== true && existing !== undefined && storedMatches(path, existing)) {
      log(`kept    ${spec.id} (revision ${existing.revision})`);
      entries.push(existing);
      continue;
    }
    const pinned = options.refresh !== true && spec.format === "wikitext" ? existing?.revision : undefined;
    const fetched = await fetchText(spec, options.httpGet, options.config.userAgent, pinned);
    writeFileAtomic(path, fetched.text);
    const entry = lockEntryFor(spec, fetched, now());
    log(`fetched ${spec.id} (revision ${entry.revision}, ${entry.bytes} bytes)`);
    entries.push(entry);
  }
  return { version: 1, sources: entries };
}
