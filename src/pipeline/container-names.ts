/**
 * Names and labels of the verifier containers, and the clean-up of the ones a dead run left behind.
 *
 * A container started for a step gets a name that is a pure function of campaign, item, step and attempt, and two
 * labels, `gs.campaign` and `gs.item`. At start-up and before a step the containers that carry THIS campaign's label
 * are listed and removed; a container without that label is never looked at.
 */
import { createHash } from "node:crypto";

export const CAMPAIGN_LABEL = "gs.campaign";
export const ITEM_LABEL = "gs.item";

export interface ContainerIdentityInput {
  readonly campaign: string;
  readonly item: string;
  readonly step: string;
  readonly attempt: number;
}

export interface ContainerIdentity {
  /** Valid docker container name, deterministic for the input. */
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  /** `--label k=v` pairs, ready for the argument list of `docker run`. */
  readonly labelArgs: readonly string[];
}

function slug(text: string, max: number): string {
  return text.replaceAll(/[^A-Za-z0-9_.-]/g, "-").slice(0, max);
}

/** Name and labels of the container of one step attempt. The same input always gives the same result. */
export function containerIdentity(input: ContainerIdentityInput): ContainerIdentity {
  if (!Number.isInteger(input.attempt) || input.attempt < 0) throw new Error("attempt must be a non-negative integer");
  const digest = createHash("sha256").update(JSON.stringify([input.campaign, input.item, input.step, input.attempt])).digest("hex").slice(0, 10);
  const name = `gs-${slug(input.campaign, 24)}-${slug(input.step, 24)}-a${input.attempt}-${digest}`;
  const labels = { [CAMPAIGN_LABEL]: input.campaign, [ITEM_LABEL]: input.item };
  return { name, labels, labelArgs: Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]) };
}

/** The result of one docker command, as much as the clean-up needs. */
export interface DockerCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly spawnError: { readonly message: string } | null;
}

/** Runs `docker <argv>`; the real one is `runDockerCommand` of src/verify/docker.ts. */
export type DockerCommand = (argv: readonly string[], timeoutMs: number) => Promise<DockerCommandResult>;

export interface CleanupResult {
  readonly removed: readonly string[];
  /** Why nothing could be done (docker missing, a command failed); null when the clean-up ran. */
  readonly skipped: string | null;
}

const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const COMMAND_TIMEOUT_MS = 60_000;

/** argv of the listing of this campaign's containers: only those with its label, exited or not. */
export function listCampaignContainersArgv(campaign: string): string[] {
  return ["ps", "-a", "-q", "--no-trunc", "--filter", `label=${CAMPAIGN_LABEL}=${campaign}`];
}

/**
 * Removes every container of this campaign (by label), running or not. Safe because one process holds the campaign's
 * lease and runs one item at a time. Never throws: a clean-up that cannot run is reported in `skipped`.
 */
export async function removeCampaignContainers(campaign: string, docker: DockerCommand): Promise<CleanupResult> {
  try {
    const listed = await docker(listCampaignContainersArgv(campaign), COMMAND_TIMEOUT_MS);
    if (listed.spawnError !== null) return { removed: [], skipped: `docker could not run: ${listed.spawnError.message}` };
    if (listed.exitCode !== 0) return { removed: [], skipped: `docker ps exited with ${String(listed.exitCode)}` };
    const ids = listed.stdout.split(/\s+/).filter((id) => CONTAINER_ID.test(id));
    if (ids.length === 0) return { removed: [], skipped: null };
    const removal = await docker(["rm", "-f", ...ids], COMMAND_TIMEOUT_MS);
    if (removal.spawnError !== null || removal.exitCode !== 0) return { removed: [], skipped: "docker rm did not succeed" };
    return { removed: ids, skipped: null };
  } catch (error) {
    return { removed: [], skipped: error instanceof Error ? error.message : String(error) };
  }
}
