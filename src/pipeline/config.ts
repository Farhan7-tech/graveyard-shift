/**
 * Loads the crew's fixed inputs from the repository: the target, the locked reference sources, the verifier image
 * evidence and the baseline test count. Every missing or malformed piece is an error: nothing is guessed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../json.js";
import { parseTargetConfig, type TargetConfig } from "../pit/target.js";
import { parseSourcesConfig, parseSourcesLock, type SourcesConfig, type SourcesLock } from "../sources/config.js";
import type { VerifierFacts } from "./context.js";

export class CrewConfigError extends Error {
  override readonly name = "CrewConfigError";
}

/** Root of this repository (two levels above src/pipeline). */
export function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function readJson(path: string): unknown {
  if (!existsSync(path)) throw new CrewConfigError(`${path} does not exist.`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CrewConfigError(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function field(value: unknown, path: readonly string[]): string {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) throw new CrewConfigError(`verifier evidence lacks ${path.join(".")}`);
    current = current[key];
  }
  if (typeof current !== "string" || current.trim() === "") throw new CrewConfigError(`verifier evidence lacks ${path.join(".")}`);
  return current;
}

export interface FixedInputs {
  readonly target: TargetConfig;
  readonly sources: SourcesConfig;
  readonly lock: SourcesLock;
  readonly verifier: VerifierFacts;
}

export function loadFixedInputs(root: string = repositoryRoot()): FixedInputs {
  const target = parseTargetConfig(readJson(join(root, "config", "target.json")));
  const sources = parseSourcesConfig(readJson(join(root, "config", "sources.json")));
  const lock = parseSourcesLock(readJson(join(root, "config", "sources.lock.json")));
  const evidence = readJson(join(root, "evidence", "verifier-image.json"));
  const dockerfile = join(root, "docker", "verifier", "Dockerfile");
  const job = join(root, "docker", "verifier", "job.sh");
  if (!existsSync(dockerfile) || !existsSync(job)) throw new CrewConfigError("docker/verifier/Dockerfile and job.sh are required.");
  const baseCommit = field(evidence, ["versions", "base_commit"]);
  if (baseCommit !== target.baseCommit) throw new CrewConfigError("The verifier image was built for another base commit than config/target.json names.");
  return {
    target,
    sources,
    lock,
    verifier: {
      imageId: field(evidence, ["image", "id"]),
      baseImageDigest: field(evidence, ["base", "digest"]),
      jdk: field(evidence, ["versions", "java"]),
      maven: field(evidence, ["versions", "maven"]),
      pit: field(evidence, ["versions", "pit"]),
      junitPlugin: field(evidence, ["versions", "pit_junit5_plugin"]),
      mutators: field(evidence, ["settings", "mutators"]),
      dockerfile: readFileSync(dockerfile, "utf8"),
      jobScript: readFileSync(job, "utf8"),
    },
  };
}

/**
 * Tests the target's own suite runs at the base commit. An explicit number wins; otherwise the newest recorded
 * baseline evidence for the same base commit is used (its Maven surefire total).
 */
export function resolveBaselineTestCount(explicit: number | undefined, baseCommit: string, root: string = repositoryRoot()): number {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit <= 0) throw new CrewConfigError("--baseline-tests must be a positive integer.");
    return explicit;
  }
  const dir = join(root, "evidence", "pit");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith("-baseline.json")).sort() : [];
  for (const file of [...files].reverse()) {
    const doc = readJson(join(dir, file));
    if (!isRecord(doc) || !isRecord(doc["target"]) || doc["target"]["baseCommit"] !== baseCommit) continue;
    const mavenTest = doc["mavenTest"];
    const surefire = isRecord(mavenTest) ? mavenTest["surefire"] : undefined;
    const run = isRecord(surefire) ? surefire["run"] : undefined;
    if (typeof run === "number" && Number.isSafeInteger(run) && run > 0) return run;
  }
  throw new CrewConfigError("The number of tests of the target's own suite is unknown: pass --baseline-tests or record a baseline in evidence/pit.");
}
