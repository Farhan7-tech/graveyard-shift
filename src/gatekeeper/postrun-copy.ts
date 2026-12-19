/**
 * Post-run copy of a finished campaign state.
 *
 * The campaign's own state directory is evidence and never changes. A guarded revalidation (`gatekeeper
 * --revalidate-class`) runs in a copy of it: this module makes that copy and marks it with POST-RUN-COPY.json, the only
 * state directory a revalidation accepts. The source is only read. Directories named `verify-*` that are DIRECT children
 * of the source state directory are not copied (the replay working folders), so the verification phases of a revalidated
 * class run again in the copy instead of being reused from stored files. A `verify-*` directory deeper in the tree
 * (a work item's own `verify-r1-*` phase directory) is evidence of that item and is copied. The marker lists the
 * top-level directories that were skipped.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, lstatSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { compareCodeUnits } from "../compare.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { isRecord } from "../json.js";
import { LOG_FILE } from "../workflow/coordinator.js";
import { GATEKEEPER_DIR, SUMMARY_FILE } from "./summary.js";
import { GatekeeperError } from "./types.js";

export const POST_RUN_COPY_FILE = "POST-RUN-COPY.json";

/** Directories with this name prefix that are direct children of the source state directory are not copied. */
export const SKIPPED_DIRECTORY_PREFIX = "verify-";

export interface PostRunCopyMarker {
  readonly sourceState: string;
  readonly copiedAt: string;
  readonly sourceRunLogSha256: string | null;
  readonly sourceSummarySha256: string | null;
  /** Number of files copied (the marker itself excluded). */
  readonly files: number;
  /** Names of the top-level `verify-*` directories of the source that were not copied, sorted. */
  readonly skippedTopLevelDirectories: readonly string[];
}

export interface PostRunCopyInput {
  /** The work root; `from` and `to` are names inside it. */
  readonly workRoot: string;
  readonly from: string;
  readonly to: string;
  readonly now?: () => Date;
}

export interface PostRunCopyResult {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly marker: PostRunCopyMarker;
}

/** The marker of a post-run copy, or undefined when the directory has none (or an unreadable one). */
export function readPostRunMarker(stateDir: string): PostRunCopyMarker | undefined {
  const path = join(stateDir, POST_RUN_COPY_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || typeof parsed["sourceState"] !== "string" || typeof parsed["copiedAt"] !== "string") return undefined;
    return parsed as unknown as PostRunCopyMarker;
  } catch {
    return undefined;
  }
}

function sha256OfFile(path: string): string | null {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Copies `source` into `target` (which does not exist yet) and returns how many files it copied. At the top level
 * (`skipped` given) directories with the skipped prefix are left out and their names are added to `skipped`.
 */
function copyTree(source: string, target: string, skipped?: string[]): number {
  mkdirSync(target, { recursive: true });
  let files = 0;
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const info = lstatSync(from);
    if (info.isSymbolicLink()) throw new GatekeeperError(`The state holds a link, which is not copied: ${from}`);
    if (info.isDirectory()) {
      if (skipped !== undefined && entry.name.startsWith(SKIPPED_DIRECTORY_PREFIX)) {
        skipped.push(entry.name);
        continue;
      }
      files += copyTree(from, to);
    } else if (info.isFile()) {
      copyFileSync(from, to);
      files += 1;
    } else {
      throw new GatekeeperError(`The state holds an entry that is neither a file nor a directory: ${from}`);
    }
  }
  return files;
}

/**
 * Copies a finished campaign state to a new name inside the work root and writes POST-RUN-COPY.json into the copy.
 * Refuses when the source is missing, when the target exists, or when the two overlap. Only reads the source.
 */
export function copyFinishedState(input: PostRunCopyInput): PostRunCopyResult {
  const sourceDir = resolveInWorkspace(input.workRoot, input.from);
  const targetDir = resolveInWorkspace(input.workRoot, input.to);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) throw new GatekeeperError(`The state ${input.from} does not exist in the work root.`);
  if (existsSync(targetDir)) throw new GatekeeperError(`The target ${input.to} already exists; a post-run copy never overwrites anything.`);
  if (sourceDir === targetDir || isInside(sourceDir, targetDir) || isInside(targetDir, sourceDir)) {
    throw new GatekeeperError(`The source ${input.from} and the target ${input.to} overlap.`);
  }
  const runLogSha256 = sha256OfFile(join(sourceDir, LOG_FILE));
  const summarySha256 = sha256OfFile(join(sourceDir, GATEKEEPER_DIR, SUMMARY_FILE));
  let files: number;
  const skippedTopLevelDirectories: string[] = [];
  try {
    files = copyTree(sourceDir, targetDir, skippedTopLevelDirectories);
  } catch (error) {
    // The target did not exist before this call, so removing the partial copy touches nothing else.
    rmSync(targetDir, { recursive: true, force: true });
    throw error;
  }
  const marker: PostRunCopyMarker = {
    sourceState: input.from,
    copiedAt: (input.now ?? (() => new Date()))().toISOString(),
    sourceRunLogSha256: runLogSha256,
    sourceSummarySha256: summarySha256,
    files,
    skippedTopLevelDirectories: skippedTopLevelDirectories.sort(compareCodeUnits),
  };
  writeJsonAtomic(join(targetDir, POST_RUN_COPY_FILE), marker);
  return { sourceDir, targetDir, marker };
}
