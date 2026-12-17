import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Environment variable that names the Git executable (an absolute path to an existing file). */
export const GIT_VARIABLE = "GRAVEYARD_GIT";

const WINDOWS_GIT_LOCATIONS: readonly string[] = [
  String.raw`C:\Program Files\Git\cmd\git.exe`,
  String.raw`C:\Program Files (x86)\Git\cmd\git.exe`,
];
const POSIX_GIT_LOCATIONS: readonly string[] = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

export interface GitLookup {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
}

/**
 * Absolute path of the Git executable. Git is never found through PATH: that variable may name writable
 * directories. GRAVEYARD_GIT wins when set (it must be absolute and exist); otherwise the first existing
 * fixed system install location is used. Throws with advice when none exists.
 */
export function gitExecutable(lookup: GitLookup = {}): string {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const exists = lookup.exists ?? existsSync;
  const configured = env[GIT_VARIABLE];
  if (configured !== undefined && configured !== "") {
    if (!isAbsolute(configured)) {
      throw new Error(`${GIT_VARIABLE} must be an absolute path to the git executable.`);
    }
    if (!exists(configured)) {
      throw new Error(`${GIT_VARIABLE} points to a file that does not exist.`);
    }
    return configured;
  }
  const locations = platform === "win32" ? WINDOWS_GIT_LOCATIONS : POSIX_GIT_LOCATIONS;
  const found = locations.find((location) => exists(location));
  if (found === undefined) {
    throw new Error(
      `Git was not found in a fixed install location (${locations.join(", ")}). ` +
        `Install Git there or set ${GIT_VARIABLE} to the absolute path of the git executable.`,
    );
  }
  return found;
}
