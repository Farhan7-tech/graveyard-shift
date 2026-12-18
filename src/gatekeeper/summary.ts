/**
 * The Gatekeeper's files: one state file per class and the summary the Gazette reads. Both are written atomically.
 *
 *   <state>/gatekeeper/classes/<stem>.json     the latest ClassState of the class, keyed by its full name (classFileStem)
 *   <state>/gatekeeper/summary.json           schema gs.gatekeeper.v1, assembled from the state files
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareCodeUnits } from "../compare.js";
import { writeJsonAtomic } from "../fs/atomic.js";
import { isRecord } from "../json.js";
import {
  SUMMARY_SCHEMA,
  type ClassState,
  type GatekeeperSummary,
  type GatekeeperSummaryClass,
  type SummaryCertificate,
} from "./types.js";

export const GATEKEEPER_DIR = "gatekeeper";
export const SUMMARY_FILE = "summary.json";

export function gatekeeperDir(stateDir: string): string {
  return join(stateDir, GATEKEEPER_DIR);
}

/** The simple name of a fully qualified class name. */
export function simpleNameOf(className: string): string {
  return className.slice(className.lastIndexOf(".") + 1);
}

/**
 * The file name stem of a class's Gatekeeper files: the fully qualified name with unsafe characters replaced, plus a
 * prefix of the sha256 of the exact name. The hash keeps distinct names apart even when the readable part collides
 * (replacement, truncation, a case-insensitive filesystem).
 */
export function classFileStem(className: string): string {
  const readable = className.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return `${readable}-${createHash("sha256").update(className, "utf8").digest("hex").slice(0, 12)}`;
}

export function classStatePath(stateDir: string, className: string): string {
  return join(gatekeeperDir(stateDir), "classes", `${classFileStem(className)}.json`);
}

export function writeClassState(stateDir: string, state: ClassState): void {
  writeJsonAtomic(classStatePath(stateDir, state.className), state);
}

/**
 * Every recorded class state, sorted by fully qualified name. Files written before the key became the full name are
 * `classes/<SimpleName>.json`; they are still read, never rewritten. When an old and a new file describe the same
 * className the new one wins; different classNames are never merged.
 */
export function readClassStates(stateDir: string): ClassState[] {
  const dir = join(gatekeeperDir(stateDir), "classes");
  if (!existsSync(dir)) return [];
  const byName = new Map<string, { readonly state: ClassState; readonly current: boolean }>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort(compareCodeUnits)) {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (!isRecord(parsed) || typeof parsed["class"] !== "string" || typeof parsed["head"] !== "string") continue;
    const className = typeof parsed["className"] === "string" && parsed["className"] !== "" ? parsed["className"] : parsed["class"];
    const state = { ...(parsed as unknown as ClassState), className };
    const current = file === `${classFileStem(className)}.json`;
    const known = byName.get(className);
    if (known === undefined || (current && !known.current)) byName.set(className, { state, current });
  }
  return [...byName.values()].map((e) => e.state).sort((a, b) => compareCodeUnits(a.className, b.className));
}

function summaryCertificates(state: ClassState): SummaryCertificate[] {
  return state.certificates.map((c) => ({ id: c.id, current: c.final, supersedes: c.supersedes }));
}

function summaryClass(state: ClassState): GatekeeperSummaryClass {
  return {
    class: state.class,
    className: state.className,
    branch: state.branch,
    head: state.head,
    pr: state.pr === null ? null : { number: state.pr.number, url: state.pr.url },
    sonar: { status: state.sonar.status, analysisDate: state.sonar.analysisDate, url: state.sonar.url },
    correctionRounds: state.correctionRounds,
    blocker: state.blocker,
    certificates: summaryCertificates(state),
  };
}

export function buildSummary(campaign: string, states: readonly ClassState[], generatedAt: Date): GatekeeperSummary {
  return { schema: SUMMARY_SCHEMA, campaign, generatedAt: generatedAt.toISOString(), classes: [...states].sort((a, b) => compareCodeUnits(a.className, b.className)).map(summaryClass) };
}

/** Rebuilds summary.json from the class state files. */
export function writeSummary(stateDir: string, campaign: string, now: Date): GatekeeperSummary {
  const summary = buildSummary(campaign, readClassStates(stateDir), now);
  writeJsonAtomic(join(gatekeeperDir(stateDir), SUMMARY_FILE), summary);
  return summary;
}

/** Saves one class state and refreshes the summary. */
export function persistClassState(stateDir: string, campaign: string, state: ClassState, now: Date): void {
  writeClassState(stateDir, state);
  writeSummary(stateDir, campaign, now);
}
