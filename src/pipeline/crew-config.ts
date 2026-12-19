/**
 * crew-config.json: what a campaign was started with. The limit in it is the campaign's pinned limit: it is written
 * on the first start and only changes through an explicit raise. The target configuration (name and sha256) is pinned
 * the same way, and never changes: a campaign runs on one configuration from its first start to its last.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.js";
import { DEFAULT_TARGET_CONFIG, type TargetConfigRef } from "./config.js";

export const CREW_CONFIG_FILE = "crew-config.json";

export interface CrewConfigHead {
  readonly campaign: string;
  readonly limitUsd: number;
  /** When the campaign was first started (ISO); absent in a state directory written before this field existed. */
  readonly startedAt: string | null;
  /** The pinned target configuration; null in a state directory written before it was recorded (config/target.json). */
  readonly targetConfig: TargetConfigRef | null;
}

/** The target configuration of a crew-config.json record, or null when it holds none. Throws on a damaged one. */
export function targetConfigOf(parsed: Record<string, unknown>): TargetConfigRef | null {
  const raw = parsed["targetConfig"];
  if (raw === undefined) return null;
  if (!isRecord(raw) || typeof raw["name"] !== "string" || typeof raw["sha256"] !== "string") {
    throw new Error("crew-config.json holds a malformed targetConfig.");
  }
  return { name: raw["name"], sha256: raw["sha256"] };
}

/** The pinned head of the config, or undefined when the state directory has none yet. Throws on a damaged file. */
export function readCrewConfig(stateDir: string): CrewConfigHead | undefined {
  const path = join(stateDir, CREW_CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed) || typeof parsed["campaign"] !== "string" || typeof parsed["limitUsd"] !== "number") {
    throw new Error("crew-config.json is malformed.");
  }
  return {
    campaign: parsed["campaign"],
    limitUsd: parsed["limitUsd"],
    startedAt: typeof parsed["startedAt"] === "string" ? parsed["startedAt"] : null,
    targetConfig: targetConfigOf(parsed),
  };
}

/**
 * Checks the chosen target configuration against the pinned one. A campaign that has not started takes the chosen one;
 * a started campaign without a recorded one (written before it existed) ran on config/target.json and keeps it. Anything
 * else that differs, the name or the content of the file, is refused: the campaign's results were made with the pinned one.
 */
export function checkTargetConfigPin(pinned: TargetConfigRef | null, chosen: TargetConfigRef, started: boolean): void {
  if (pinned === null) {
    if (started && chosen.name !== DEFAULT_TARGET_CONFIG) {
      throw new Error(`This campaign started before its target configuration was recorded, so it runs on config/${DEFAULT_TARGET_CONFIG}; --target-config ${chosen.name} is refused.`);
    }
    return;
  }
  if (pinned.name !== chosen.name) {
    throw new Error(`This campaign is pinned to --target-config ${pinned.name}; ${chosen.name} is refused. Start a new campaign to use another configuration.`);
  }
  if (pinned.sha256 !== chosen.sha256) {
    throw new Error(`config/${pinned.name} changed since this campaign started (pinned sha256 ${pinned.sha256}, now ${chosen.sha256}); restore it or start a new campaign.`);
  }
}
