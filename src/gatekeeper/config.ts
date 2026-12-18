/**
 * The Gatekeeper's settings: where it may publish and where it reads SonarQube, taken from config/target.json.
 * The upstream project is never a publication target; the checks here refuse it before anything else happens.
 */
import type { TargetConfig } from "../pit/target.js";
import { GatekeeperError } from "./types.js";

export const SONAR_TIMEOUT_VARIABLE = "GRAVEYARD_SONAR_TIMEOUT_S";
export const DEFAULT_SONAR_TIMEOUT_S = 1200;
export const SONAR_POLL_MS = 30_000;
export const TOKEN_VARIABLE = "GITHUB_TOKEN";

export interface GatekeeperConfig {
  /** The fork the draft PRs go to. */
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
  readonly upstreamFullName: string;
  readonly defaultBranch: string;
  readonly sonarProject: string;
  readonly sonarOrganization: string;
  readonly baseCommit: string;
}

const REPOSITORY_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;

function parseRepository(url: string, label: string): { owner: string; repo: string } {
  const match = REPOSITORY_URL.exec(url);
  const owner = match?.[1];
  const repo = match?.[2];
  if (owner === undefined || repo === undefined) throw new GatekeeperError(`${label} is not a GitHub repository URL.`);
  return { owner, repo };
}

/** The Gatekeeper's configuration; refuses a target whose publication repository is the upstream. */
export function gatekeeperConfig(target: TargetConfig): GatekeeperConfig {
  if (target.gatekeeper === undefined) throw new GatekeeperError('config/target.json has no "gatekeeper" block (defaultBranch, sonarProject, sonarOrganization).');
  const fork = parseRepository(target.repository, "repository");
  const upstream = parseRepository(target.upstream, "upstream");
  const fullName = `${fork.owner}/${fork.repo}`;
  const upstreamFullName = `${upstream.owner}/${upstream.repo}`;
  if (fullName.toLowerCase() === upstreamFullName.toLowerCase()) throw new GatekeeperError("The publication repository is the upstream project; refusing.");
  if (fork.owner.toLowerCase() === "apache") throw new GatekeeperError("The publication repository belongs to the apache organization; refusing.");
  return {
    owner: fork.owner,
    repo: fork.repo,
    fullName,
    upstreamFullName,
    defaultBranch: target.gatekeeper.defaultBranch,
    sonarProject: target.gatekeeper.sonarProject,
    sonarOrganization: target.gatekeeper.sonarOrganization,
    baseCommit: target.baseCommit,
  };
}

/** How long to wait for SonarQube to analyse a head, in milliseconds. */
export function sonarTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env[SONAR_TIMEOUT_VARIABLE];
  if (raw === undefined || raw.trim() === "") return DEFAULT_SONAR_TIMEOUT_S * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new GatekeeperError(`${SONAR_TIMEOUT_VARIABLE} must be a positive number of seconds.`);
  return Math.round(seconds * 1000);
}
