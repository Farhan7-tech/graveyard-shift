/**
 * The Gatekeeper's summary (`<state>/gatekeeper/summary.json`, schema gs.gatekeeper.v1). It is optional: when the
 * Gatekeeper has not run the file is absent and the Gazette says "not run". A file that cannot be read is reported
 * as such, never as an empty result.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.js";

export const GATEKEEPER_SCHEMA = "gs.gatekeeper.v1";
export const GATEKEEPER_DIR = "gatekeeper";
export const GATEKEEPER_FILE = "summary.json";

export interface GatekeeperCertificate {
  readonly id: string;
  /** True when the certificate is the current one of its item (not superseded), null when the summary does not say. Not final/provisional: that is certificate.json's `provisional`. */
  readonly current: boolean | null;
  readonly supersedes: string | null;
}

export interface GatekeeperClass {
  readonly className: string;
  /** Fully qualified name, null for summaries written before the field existed. */
  readonly qualifiedName: string | null;
  readonly branch: string | null;
  readonly head: string | null;
  readonly pr: { readonly number: number | null; readonly url: string | null } | null;
  readonly sonar: { readonly status: string | null; readonly analysisDate: string | null; readonly url: string | null } | null;
  readonly correctionRounds: number | null;
  readonly blocker: string | null;
  readonly certificates: readonly GatekeeperCertificate[];
}

export interface GatekeeperSummary {
  readonly campaign: string | null;
  readonly generatedAt: string | null;
  readonly classes: readonly GatekeeperClass[];
}

export type GatekeeperResult =
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly error: string }
  | { readonly state: "present"; readonly summary: GatekeeperSummary };

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function supersedesOf(value: unknown): string | null {
  if (Array.isArray(value)) {
    const ids = (value as unknown[]).filter((v): v is string => typeof v === "string");
    return ids.length === 0 ? null : ids.join(", ");
  }
  return str(value);
}

function certificateOf(value: unknown): GatekeeperCertificate | null {
  if (!isRecord(value)) return null;
  const id = str(value["id"]);
  if (id === null) return null;
  // Summaries written before the rename say `final` for the same thing.
  const flag = typeof value["current"] === "boolean" ? value["current"] : value["final"];
  return { id, current: typeof flag === "boolean" ? flag : null, supersedes: supersedesOf(value["supersedes"]) };
}

function prOf(value: unknown): GatekeeperClass["pr"] {
  return isRecord(value) ? { number: num(value["number"]), url: str(value["url"]) } : null;
}

function sonarOf(value: unknown): GatekeeperClass["sonar"] {
  return isRecord(value) ? { status: str(value["status"]), analysisDate: str(value["analysisDate"]), url: str(value["url"]) } : null;
}

function classOf(value: unknown): GatekeeperClass | null {
  if (!isRecord(value)) return null;
  const className = str(value["class"]);
  if (className === null) return null;
  const certificates = Array.isArray(value["certificates"]) ? (value["certificates"] as unknown[]) : [];
  return {
    className,
    qualifiedName: str(value["className"]),
    branch: str(value["branch"]),
    head: str(value["head"]),
    pr: prOf(value["pr"]),
    sonar: sonarOf(value["sonar"]),
    correctionRounds: num(value["correctionRounds"]),
    blocker: str(value["blocker"]),
    certificates: certificates.map(certificateOf).filter((c): c is GatekeeperCertificate => c !== null),
  };
}

/** Parses the summary's JSON value. */
export function parseGatekeeperSummary(value: unknown): GatekeeperResult {
  if (!isRecord(value)) return { state: "invalid", error: "the summary is not a JSON object" };
  const schema = value["schema"];
  if (schema !== undefined && schema !== GATEKEEPER_SCHEMA) return { state: "invalid", error: `unknown schema ${JSON.stringify(schema)}` };
  if (!Array.isArray(value["classes"])) return { state: "invalid", error: "the summary has no classes array" };
  const entries = value["classes"] as unknown[];
  const classes = entries.map(classOf);
  const bad = classes.indexOf(null);
  if (bad >= 0) return { state: "invalid", error: `classes[${bad}] has no class name` };
  return {
    state: "present",
    summary: { campaign: str(value["campaign"]), generatedAt: str(value["generatedAt"]), classes: classes as GatekeeperClass[] },
  };
}

/** Reads `<stateDir>/gatekeeper/summary.json`. */
export function readGatekeeper(stateDir: string): GatekeeperResult {
  const path = join(stateDir, GATEKEEPER_DIR, GATEKEEPER_FILE);
  if (!existsSync(path)) return { state: "absent" };
  try {
    return parseGatekeeperSummary(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    return { state: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Sonar status "OK" with no blocker is a passing class. */
export function classPasses(c: GatekeeperClass): boolean {
  return c.sonar?.status === "OK" && c.blocker === null;
}
