/**
 * The Gatekeeper's files: one state file per class and the summary the Gazette reads. Both are written atomically.
 *
 *   <state>/gatekeeper/classes/<Class>.json   the latest ClassState of the class
 *   <state>/gatekeeper/summary.json           schema gs.gatekeeper.v1, assembled from the state files
 */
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

export function classStatePath(stateDir: string, simpleName: string): string {
  return join(gatekeeperDir(stateDir), "classes", `${simpleName}.json`);
}

export function writeClassState(stateDir: string, state: ClassState): void {
  writeJsonAtomic(classStatePath(stateDir, state.class), state);
}

export function readClassStates(stateDir: string): ClassState[] {
  const dir = join(gatekeeperDir(stateDir), "classes");
  if (!existsSync(dir)) return [];
  const states: ClassState[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort(compareCodeUnits)) {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (isRecord(parsed) && typeof parsed["class"] === "string" && typeof parsed["head"] === "string") states.push(parsed as unknown as ClassState);
  }
  return states;
}

function summaryCertificates(state: ClassState): SummaryCertificate[] {
  return state.certificates.map((c) => ({ id: c.id, current: c.final, supersedes: c.supersedes }));
}

function summaryClass(state: ClassState): GatekeeperSummaryClass {
  return {
    class: state.class,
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
  return { schema: SUMMARY_SCHEMA, campaign, generatedAt: generatedAt.toISOString(), classes: states.map(summaryClass) };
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
