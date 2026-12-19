/**
 * Builds the isolated verifier image from the target clone at its pinned base commit and records what was built
 * in evidence/verifier-image.json.
 *
 *   npx tsx scripts/build-verifier-image.ts --target <name> [--work <name>] [--target-config <name>]
 *
 * --target-config is a file name inside config/ (default target.json), never a path. The default records the build in
 * evidence/verifier-image.json; another one in evidence/verifier-image.<name>, so the default evidence is never replaced.
 * --target and --work are names inside the work root (environment variable GRAVEYARD_WORK_ROOT, default .work
 * under the current directory), never free paths: the target clone is <root>/<target> and the Docker build
 * context is assembled in <root>/<work> (default "verifier-context"). The build runs online once; the image is
 * tagged graveyard-verifier:<12 hex of the content hash of Dockerfile, job.sh and config>.
 * Exit codes: 0 built and recorded, 1 a step failed, 2 usage error or missing prerequisite.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { findForbiddenStrings } from "../src/pit/evidence.js";
import { DEFAULT_TARGET_CONFIG, readTargetConfig, verifierEvidenceName } from "../src/pipeline/config.js";
import type { TargetConfig } from "../src/pit/target.js";
import { gitExecutable } from "../src/tools/executables.js";
import { GIT_VERBATIM_ARCHIVE } from "../src/verify/verifier.js";
import { runDockerCommand } from "../src/verify/docker.js";
import {
  baseImageDigest,
  buildVerifierImage,
  defineImage,
  dockerText,
  IMAGE_SHORT_TIMEOUT_MS,
  inspectImage,
  writeBuildContext,
  type ImageDefinition,
} from "../src/verify/image.js";

class UsageError extends Error {}

const SCHEMA = "gs.verifier-image.v1";
const SHORT_TIMEOUT_MS = IMAGE_SHORT_TIMEOUT_MS;

function say(message: string): void {
  console.error(`[build-verifier-image] ${message}`);
}

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

interface Setup {
  readonly root: string;
  readonly target: string;
  readonly contextDir: string;
  readonly logFile: string;
  readonly config: TargetConfig;
  /** File name inside evidence/ the build is recorded in. */
  readonly evidenceName: string;
}

function readSetup(): Setup {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      work: { type: "string", default: "verifier-context" },
      "target-config": { type: "string" },
    },
  });
  if (!values.target) {
    throw new UsageError("usage: build-verifier-image --target <name> [--work <name>] [--target-config <name>] (names inside GRAVEYARD_WORK_ROOT and config/)");
  }
  const root = workRoot();
  mkdirSync(root, { recursive: true });
  const target = resolveInWorkspace(root, values.target);
  const contextDir = resolveInWorkspace(root, values.work);
  const logFile = resolveInWorkspace(root, `${values.work}-build.log`);
  if (!existsSync(join(target, "pom.xml"))) {
    throw new UsageError("--target is not a Maven checkout (no pom.xml)");
  }
  const config = readTargetConfig(repositoryRoot(), values["target-config"] ?? DEFAULT_TARGET_CONFIG);
  return { root, target, contextDir, logFile, config: config.target, evidenceName: verifierEvidenceName(config.ref.name) };
}

function git(target: string, args: readonly string[]): Buffer {
  return execFileSync(gitExecutable(), [...GIT_VERBATIM_ARCHIVE, "-C", target, ...args], {
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sha256Of(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

interface ContextFiles {
  readonly definition: ImageDefinition;
  readonly sourceTarBytes: number;
  readonly sourceTarSha256: string;
}

/** Writes the Docker build context: the three defining files (LF endings) and the base-commit source archive. */
function assembleContext(setup: Setup): ContextFiles {
  const dir = join(repositoryRoot(), "docker", "verifier");
  const definition = defineImage(
    readFileSync(join(dir, "Dockerfile"), "utf8"),
    readFileSync(join(dir, "job.sh"), "utf8"),
    setup.config,
  );

  git(setup.target, ["cat-file", "-e", `${setup.config.baseCommit}^{commit}`]);
  const archive = git(setup.target, ["archive", "--format=tar", setup.config.baseCommit]);
  writeBuildContext(setup.contextDir, definition, archive);
  return { definition, sourceTarBytes: archive.length, sourceTarSha256: sha256Of(archive) };
}

async function docker(argv: readonly string[], timeoutMs: number, what: string): Promise<string> {
  return dockerText(runDockerCommand, argv, timeoutMs, what);
}

async function buildImage(setup: Setup, tag: string): Promise<void> {
  say(`docker build ${tag} (online; this runs the target's full build once)`);
  await buildVerifierImage({
    contextDir: setup.contextDir,
    tag,
    config: setup.config,
    logFile: setup.logFile,
    logLabel: setup.logFile.slice(setup.root.length + 1),
  });
}

/** `key=value` lines from /opt/seed-info/versions.txt inside the image. */
async function readSeedVersions(imageId: string): Promise<Record<string, string>> {
  const text = await docker(
    ["run", "--rm", "--network", "none", "--entrypoint", "cat", imageId, "/opt/seed-info/versions.txt"],
    SHORT_TIMEOUT_MS,
    "reading the seed information",
  );
  const versions: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-z0-9_]+)=(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      versions[match[1]] = match[2];
    }
  }
  for (const required of ["pit", "pit_junit5_plugin", "java", "maven", "base_commit"]) {
    if (!versions[required]) {
      throw new Error(`the image's version file lacks ${required}`);
    }
  }
  return versions;
}

async function main(): Promise<number> {
  const setup = readSetup();
  const context = assembleContext(setup);
  const { hashes, tag, baseReference } = context.definition;
  await buildImage(setup, tag);
  const facts = await inspectImage(tag, runDockerCommand);
  const versions = await readSeedVersions(facts.id);
  const serverVersion = (
    await docker(["version", "--format", "{{.Server.Version}}"], SHORT_TIMEOUT_MS, "docker version")
  ).trim();

  const evidence = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    image: {
      tag,
      id: facts.id,
      sizeBytes: facts.sizeBytes,
      created: facts.created,
      os: facts.os,
      architecture: facts.architecture,
    },
    base: { reference: baseReference, digest: baseImageDigest(baseReference) },
    contentHash: {
      short: hashes.shortHash,
      combinedSha256: hashes.combinedSha256,
      dockerfileSha256: hashes.dockerfileSha256,
      jobScriptSha256: hashes.jobScriptSha256,
      configSha256: hashes.configSha256,
    },
    target: {
      repository: setup.config.repository,
      baseCommit: setup.config.baseCommit,
      sourceTarBytes: context.sourceTarBytes,
      sourceTarSha256: context.sourceTarSha256,
    },
    versions,
    settings: {
      targetClasses: setup.config.targetClasses,
      targetTests: setup.config.targetTests,
      mutators: setup.config.mutators,
      threads: setup.config.threads,
      fullMutationMatrix: setup.config.fullMutationMatrix,
    },
    docker: { serverVersion },
  };
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  const leaks = findForbiddenStrings(text, [setup.target, setup.contextDir, setup.root, homedir(), repositoryRoot()]);
  if (leaks.length > 0) {
    throw new Error("evidence would contain local absolute paths; not written");
  }
  writeJsonAtomic(join(repositoryRoot(), "evidence", setup.evidenceName), evidence);
  say(`wrote evidence/${setup.evidenceName} for ${tag} (${facts.id})`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
