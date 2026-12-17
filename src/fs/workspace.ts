import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Environment variable that names the one directory all command-line names are resolved in. */
export const WORK_ROOT_VARIABLE = "GRAVEYARD_WORK_ROOT";

/** Directory under the current directory used when {@link WORK_ROOT_VARIABLE} is not set. */
export const DEFAULT_WORK_DIRECTORY = ".work";

/** One path segment: starts with a letter or digit, then letters, digits, '.', '_' or '-'. */
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A name from the command line does not stay inside the work root. */
export class WorkspacePathError extends Error {
  override readonly name = "WorkspacePathError";
}

/** The work root: the variable's value, or `<current directory>/.work`. Not created here. */
export function workRoot(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const configured = env[WORK_ROOT_VARIABLE];
  return resolve(cwd, configured === undefined || configured === "" ? DEFAULT_WORK_DIRECTORY : configured);
}

function fold(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.length > prefix.length && fold(candidate).startsWith(fold(prefix));
}

/**
 * Splits a name on "/" and returns each segment as the regular expression's own match result, so the
 * value handed on is built from the validated text and never from the raw argument.
 */
function validatedSegments(name: string): string[] {
  if (name === "") {
    throw new WorkspacePathError("A name inside the work root must not be empty.");
  }
  return name.split("/").map((segment) => {
    const match = SEGMENT_PATTERN.exec(segment);
    if (match === null) {
      throw new WorkspacePathError(
        `Invalid name ${JSON.stringify(name)}: every segment must start with a letter or digit and hold only ` +
          "letters, digits, '.', '_' or '-'; segments are separated by '/'. Paths, drive letters and '..' are not accepted.",
      );
    }
    return match[0];
  });
}

/** Throws when the deepest existing part of `candidate` resolves through a link to a place outside `root`. */
function assertNoLinkEscape(root: string, candidate: string): void {
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
    return;
  }
  const realRoot = realpathSync.native(root);
  let probe = candidate;
  while (probe !== root && lstatSync(probe, { throwIfNoEntry: false }) === undefined) {
    probe = dirname(probe);
  }
  let realProbe: string;
  try {
    realProbe = realpathSync.native(probe);
  } catch {
    throw new WorkspacePathError("A path inside the work root is a link that cannot be resolved; refusing to use it.");
  }
  if (fold(realProbe) !== fold(realRoot) && !isStrictlyInside(realRoot, realProbe)) {
    throw new WorkspacePathError("A path inside the work root resolves through a link to a place outside it.");
  }
}

/**
 * Resolves `name` (one or more segments separated by "/") inside `root`. A segment must match
 * `^[A-Za-z0-9][A-Za-z0-9._-]*$`, so "..", a leading dash, a drive letter, an absolute path, a UNC
 * path and an empty segment are all refused. The result is strictly inside `root`, and an existing
 * path that resolves through a link to somewhere outside the real root is refused too.
 */
export function resolveInWorkspace(root: string, name: string): string {
  const absoluteRoot = resolve(root);
  const resolved = resolve(join(absoluteRoot, ...validatedSegments(name)));
  if (!isStrictlyInside(absoluteRoot, resolved)) {
    throw new WorkspacePathError(`Name ${JSON.stringify(name)} is not inside the work root.`);
  }
  assertNoLinkEscape(absoluteRoot, resolved);
  return resolved;
}
