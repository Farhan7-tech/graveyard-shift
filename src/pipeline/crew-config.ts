/**
 * crew-config.json: what a campaign was started with. The limit in it is the campaign's pinned limit: it is written
 * on the first start and only changes through an explicit raise.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.js";

export const CREW_CONFIG_FILE = "crew-config.json";

export interface CrewConfigHead {
  readonly campaign: string;
  readonly limitUsd: number;
  /** When the campaign was first started (ISO); absent in a state directory written before this field existed. */
  readonly startedAt: string | null;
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
  };
}
