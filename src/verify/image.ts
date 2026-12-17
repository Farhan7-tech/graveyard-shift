/**
 * Building and finding the isolated verifier image. Shared by `scripts/build-verifier-image.ts` (the original
 * build) and the certificate reproducer (rebuild from the archived Dockerfile and job script).
 *
 * The image tag is `graveyard-verifier:<12 hex of the content hash of Dockerfile, job.sh and config>`. Docker is
 * reached only through the injected {@link DockerCommand}, so tests need no Docker.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TargetConfig } from "../pit/target.js";
import {
  normalizeLineEndings,
  parseBaseImage,
  runDockerCommand,
  verifierConfigEnv,
  verifierImageHashes,
  verifierImageTag,
  type RawRun,
  type VerifierImageHashes,
} from "./docker.js";

export type DockerCommand = (argv: readonly string[], timeoutMs: number, maxStdoutBytes?: number) => Promise<RawRun>;

export const IMAGE_BUILD_TIMEOUT_MS = 60 * 60 * 1000;
export const IMAGE_SHORT_TIMEOUT_MS = 2 * 60 * 1000;

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

/** What defines an image: the normalized text of its three files and what follows from them. */
export interface ImageDefinition {
  readonly dockerfile: string;
  readonly jobScript: string;
  readonly configEnv: string;
  readonly hashes: VerifierImageHashes;
  readonly tag: string;
  /** The digest-pinned base image reference of the Dockerfile. */
  readonly baseReference: string;
}

/** Normalizes line endings, hashes the files and derives the tag. Throws when the Dockerfile is not digest-pinned. */
export function defineImage(dockerfile: string, jobScript: string, config: TargetConfig): ImageDefinition {
  const normalizedDockerfile = normalizeLineEndings(dockerfile);
  const normalizedJob = normalizeLineEndings(jobScript);
  const configEnv = verifierConfigEnv(config);
  const hashes = verifierImageHashes({ dockerfile: normalizedDockerfile, jobScript: normalizedJob, configEnv });
  return {
    dockerfile: normalizedDockerfile,
    jobScript: normalizedJob,
    configEnv,
    hashes,
    tag: verifierImageTag(hashes),
    baseReference: parseBaseImage(normalizedDockerfile),
  };
}

/** The digest part (`sha256:...`) of a pinned base image reference. */
export function baseImageDigest(baseReference: string): string {
  return baseReference.slice(baseReference.indexOf("@") + 1);
}

/** Writes the Docker build context: the three defining files (LF endings) and the base-commit source archive. */
export function writeBuildContext(contextDir: string, definition: ImageDefinition, sourceTar: Uint8Array): void {
  rmSync(contextDir, { recursive: true, force: true });
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(contextDir, "Dockerfile"), definition.dockerfile);
  writeFileSync(join(contextDir, "job.sh"), definition.jobScript);
  writeFileSync(join(contextDir, "config.env"), definition.configEnv);
  writeFileSync(join(contextDir, "target-src.tar"), sourceTar);
}

export function buildArguments(config: TargetConfig): string[] {
  const values: ReadonlyArray<readonly [string, string]> = [
    ["BASE_COMMIT", config.baseCommit],
    ["PIT_VERSION", config.pitVersion],
    ["PIT_JUNIT5_PLUGIN_VERSION", config.pitJunit5PluginVersion],
    ["COMMONS_TEXT_VERSION", config.commonsTextVersion],
    ["COMMONS_LANG3_VERSION", config.commonsLang3Version],
  ];
  return values.flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]);
}

/** Runs a docker command that must succeed and returns its standard output. */
export async function dockerText(run: DockerCommand, argv: readonly string[], timeoutMs: number, what: string): Promise<string> {
  const result = await run(argv, timeoutMs, 128 * 1024 * 1024);
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    const detail = result.spawnError?.message ?? result.stderr.slice(-1500);
    throw new Error(`${what} failed (exit ${result.exitCode}, timed out: ${result.timedOut}): ${detail}`);
  }
  return result.stdout.toString("utf8");
}

export interface BuildImageInput {
  readonly contextDir: string;
  readonly tag: string;
  readonly config: TargetConfig;
  /** Where the full build output is written, or null to write none. */
  readonly logFile: string | null;
  /** How the failure message names the log file. */
  readonly logLabel?: string;
  readonly run?: DockerCommand;
}

/** `docker build` of an already written context. Online: the target's full build runs once. */
export async function buildVerifierImage(input: BuildImageInput): Promise<void> {
  const run = input.run ?? runDockerCommand;
  const result = await run(
    [
      "build",
      "--progress=plain",
      "--tag",
      input.tag,
      ...buildArguments(input.config),
      "--file",
      join(input.contextDir, "Dockerfile"),
      input.contextDir,
    ],
    IMAGE_BUILD_TIMEOUT_MS,
    256 * 1024 * 1024,
  );
  if (input.logFile !== null) {
    writeFileSync(input.logFile, `${result.stdout.toString("utf8")}\n${result.stderr}`);
  }
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    const where = input.logLabel === undefined ? "" : `; see ${input.logLabel}`;
    const detail = result.spawnError?.message ?? "";
    const suffix = detail === "" ? "" : `: ${detail}`;
    throw new Error(`docker build failed (exit ${result.exitCode}, timed out: ${result.timedOut})${where}${suffix}`);
  }
}

export interface ImageFacts {
  readonly id: string;
  readonly sizeBytes: number;
  readonly created: string;
  readonly os: string;
  readonly architecture: string;
}

const INSPECT_FORMAT = "{{.Id}}|{{.Size}}|{{.Created}}|{{.Os}}|{{.Architecture}}";

function parseFacts(text: string): ImageFacts {
  const [id, size, created, os, architecture] = text.trim().split("|");
  const sizeBytes = Number(size);
  if (!id || !IMAGE_ID.test(id) || !Number.isSafeInteger(sizeBytes) || !created || !os || !architecture) {
    throw new Error("docker image inspect returned an unexpected answer");
  }
  return { id, sizeBytes, created, os, architecture };
}

/** Facts of a local image. Throws when it does not exist. */
export async function inspectImage(reference: string, run: DockerCommand = runDockerCommand): Promise<ImageFacts> {
  const text = await dockerText(run, ["image", "inspect", "--format", INSPECT_FORMAT, reference], IMAGE_SHORT_TIMEOUT_MS, "docker image inspect");
  return parseFacts(text);
}

/**
 * Facts of a local image, or null when Docker says there is no such image. Any other problem (Docker missing,
 * timeout, an unexpected answer) throws: an unknown state is never taken for "absent".
 */
export async function findImage(reference: string, run: DockerCommand = runDockerCommand): Promise<ImageFacts | null> {
  const result = await run(["image", "inspect", "--format", INSPECT_FORMAT, reference], IMAGE_SHORT_TIMEOUT_MS, 1024 * 1024);
  if (result.spawnError !== null || result.timedOut) {
    throw new Error(`docker image inspect could not run: ${result.spawnError?.message ?? "timed out"}`);
  }
  if (result.exitCode === 0) {
    return parseFacts(result.stdout.toString("utf8"));
  }
  if (/no such (image|object)/i.test(result.stderr)) {
    return null;
  }
  throw new Error(`docker image inspect failed (exit ${result.exitCode}): ${result.stderr.slice(-500)}`);
}
