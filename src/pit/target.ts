export interface TargetConfig {
  readonly repository: string;
  readonly upstream: string;
  readonly baseCommit: string;
  readonly pitVersion: string;
  readonly pitJunit5PluginVersion: string;
  readonly commonsTextVersion: string;
  readonly commonsLang3Version: string;
  readonly threads: number;
  readonly fullMutationMatrix: boolean;
  readonly mutators: string;
  readonly targetTests: string;
  readonly targetClasses: readonly string[];
  /** Where the Gatekeeper publishes class draft PRs and reads SonarQube. Optional: only the Gatekeeper needs it. */
  readonly gatekeeper?: GatekeeperTarget;
}

export interface GatekeeperTarget {
  /** Default branch of the fork; every draft PR targets it. */
  readonly defaultBranch: string;
  /** SonarQube Cloud project key. */
  readonly sonarProject: string;
  readonly sonarOrganization: string;
}

export class TargetConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetConfigError";
  }
}

const KEYS = [
  "repository",
  "upstream",
  "baseCommit",
  "pitVersion",
  "pitJunit5PluginVersion",
  "commonsTextVersion",
  "commonsLang3Version",
  "threads",
  "fullMutationMatrix",
  "mutators",
  "targetTests",
  "targetClasses",
  "gatekeeper",
] as const;

const GATEKEEPER_KEYS = ["defaultBranch", "sonarProject", "sonarOrganization"] as const;

function text(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) {
    throw new TargetConfigError(`${key} must be a non-empty string without surrounding whitespace`);
  }
  return value;
}

function httpsUrl(raw: Record<string, unknown>, key: string): string {
  const value = text(raw, key);
  if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    throw new TargetConfigError(`${key} must be a https://github.com/<owner>/<repo> URL`);
  }
  return value;
}

function version(raw: Record<string, unknown>, key: string): string {
  const value = text(raw, key);
  if (!/^\d+(\.\d+)*$/.test(value)) {
    throw new TargetConfigError(`${key} must be a dotted numeric version, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** A class or test pattern is passed to PIT in a comma-separated list, so it may hold neither commas nor spaces. */
function pattern(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.$*]+$/.test(value)) {
    throw new TargetConfigError(`${label} must be a package/class glob without commas or spaces`);
  }
  return value;
}

function gatekeeperText(raw: Record<string, unknown>, key: string): string {
  const value = text(raw, key);
  if (!/^[A-Za-z0-9._:/-]+$/.test(value)) {
    throw new TargetConfigError(`gatekeeper.${key} holds characters that are not allowed`);
  }
  return value;
}

function parseGatekeeper(raw: unknown): GatekeeperTarget {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TargetConfigError("gatekeeper must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(GATEKEEPER_KEYS as readonly string[]).includes(key)) {
      throw new TargetConfigError(`unknown key gatekeeper.${key}`);
    }
  }
  return {
    defaultBranch: gatekeeperText(obj, "defaultBranch"),
    sonarProject: gatekeeperText(obj, "sonarProject"),
    sonarOrganization: gatekeeperText(obj, "sonarOrganization"),
  };
}

/** Strictly validate config/target.json. Unknown keys are errors. */
export function parseTargetConfig(raw: unknown): TargetConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TargetConfigError("target config must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      throw new TargetConfigError(`unknown key ${key}`);
    }
  }
  const baseCommit = text(obj, "baseCommit");
  if (!/^[0-9a-f]{40}$/.test(baseCommit)) {
    throw new TargetConfigError("baseCommit must be a full 40-character lowercase hex SHA");
  }
  const threads = obj["threads"];
  if (typeof threads !== "number" || !Number.isInteger(threads) || threads < 1 || threads > 64) {
    throw new TargetConfigError("threads must be an integer from 1 to 64");
  }
  const full = obj["fullMutationMatrix"];
  if (typeof full !== "boolean") {
    throw new TargetConfigError("fullMutationMatrix must be a boolean");
  }
  const classes = obj["targetClasses"];
  if (!Array.isArray(classes) || classes.length === 0) {
    throw new TargetConfigError("targetClasses must be a non-empty array");
  }
  const targetClasses = classes.map((c: unknown, i) => pattern(c, `targetClasses[${i}]`));
  if (new Set(targetClasses).size !== targetClasses.length) {
    throw new TargetConfigError("targetClasses holds a duplicate");
  }
  return {
    repository: httpsUrl(obj, "repository"),
    upstream: httpsUrl(obj, "upstream"),
    baseCommit,
    pitVersion: version(obj, "pitVersion"),
    pitJunit5PluginVersion: version(obj, "pitJunit5PluginVersion"),
    commonsTextVersion: version(obj, "commonsTextVersion"),
    commonsLang3Version: version(obj, "commonsLang3Version"),
    threads,
    fullMutationMatrix: full,
    mutators: pattern(text(obj, "mutators"), "mutators"),
    targetTests: pattern(obj["targetTests"], "targetTests"),
    targetClasses,
    ...(obj["gatekeeper"] === undefined ? {} : { gatekeeper: parseGatekeeper(obj["gatekeeper"]) }),
  };
}
