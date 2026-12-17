/**
 * Builds the isolated verifier image from the target clone at its pinned base commit and records what was built
 * in evidence/verifier-image.json.
 *
 *   npx tsx scripts/build-verifier-image.ts --target <name> [--work <name>]
 *
 * --target and --work are names inside the work root (environment variable GRAVEYARD_WORK_ROOT, default .work
 * under the current directory), never free paths: the target clone is <root>/<target> and the Docker build
 * context is assembled in <root>/<work> (default "verifier-context"). The build runs online once; the image is
 * tagged graveyard-verifier:<12 hex of the content hash of Dockerfile, job.sh and config>.
 * Exit codes: 0 built and recorded, 1 a step failed, 2 usage error or missing prerequisite.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../src/fs/atomic.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { findForbiddenStrings } from "../src/pit/evidence.js";
import { parseTargetConfig, type TargetConfig } from "../src/pit/target.js";
import { gitExecutable } from "../src/tools/executables.js";
import { GIT_VERBATIM_ARCHIVE } from "../src/verify/verifier.js";
import {
  normalizeLineEndings,
  parseBaseImage,
  runDockerCommand,
  verifierConfigEnv,
  verifierImageHashes,
  verifierImageTag,
  type VerifierImageHashes,
} from "../src/verify/docker.js";

class UsageError extends Error {}

const SCHEMA = "gs.verifier-image.v1";
const BUILD_TIMEOUT_MS = 60 * 60 * 1000;
const SHORT_TIMEOUT_MS = 2 * 60 * 1000;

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
}

function readSetup(): Setup {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      work: { type: "string", default: "verifier-context" },
    },
  });
  if (!values.target) {
    throw new UsageError("usage: build-verifier-image --target <name> [--work <name>] (names inside GRAVEYARD_WORK_ROOT)");
  }
  const root = workRoot();
  mkdirSync(root, { recursive: true });
  const target = resolveInWorkspace(root, values.target);
  const contextDir = resolveInWorkspace(root, values.work);
  const logFile = resolveInWorkspace(root, `${values.work}-build.log`);
  if (!existsSync(join(target, "pom.xml"))) {
    throw new UsageError("--target is not a Maven checkout (no pom.xml)");
  }
  const config = parseTargetConfig(JSON.parse(readFileSync(join(repositoryRoot(), "config", "target.json"), "utf8")));
  return { root, target, contextDir, logFile, config };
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
  readonly dockerfile: string;
  readonly hashes: VerifierImageHashes;
  readonly sourceTarBytes: number;
  readonly sourceTarSha256: string;
}

/** Writes the Docker build context: the three defining files (LF endings) and the base-commit source archive. */
function assembleContext(setup: Setup): ContextFiles {
  const dir = join(repositoryRoot(), "docker", "verifier");
  const dockerfile = normalizeLineEndings(readFileSync(join(dir, "Dockerfile"), "utf8"));
  const jobScript = normalizeLineEndings(readFileSync(join(dir, "job.sh"), "utf8"));
  const configEnv = verifierConfigEnv(setup.config);
  const hashes = verifierImageHashes({ dockerfile, jobScript, configEnv });

  git(setup.target, ["cat-file", "-e", `${setup.config.baseCommit}^{commit}`]);
  const archive = git(setup.target, ["archive", "--format=tar", setup.config.baseCommit]);

  rmSync(setup.contextDir, { recursive: true, force: true });
  mkdirSync(setup.contextDir, { recursive: true });
  writeFileSync(join(setup.contextDir, "Dockerfile"), dockerfile);
  writeFileSync(join(setup.contextDir, "job.sh"), jobScript);
  writeFileSync(join(setup.contextDir, "config.env"), configEnv);
  writeFileSync(join(setup.contextDir, "target-src.tar"), archive);
  return { dockerfile, hashes, sourceTarBytes: archive.length, sourceTarSha256: sha256Of(archive) };
}

function buildArguments(config: TargetConfig): string[] {
  const values: ReadonlyArray<readonly [string, string]> = [
    ["BASE_COMMIT", config.baseCommit],
    ["PIT_VERSION", config.pitVersion],
    ["PIT_JUNIT5_PLUGIN_VERSION", config.pitJunit5PluginVersion],
    ["COMMONS_TEXT_VERSION", config.commonsTextVersion],
    ["COMMONS_LANG3_VERSION", config.commonsLang3Version],
  ];
  return values.flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]);
}

async function docker(argv: readonly string[], timeoutMs: number, what: string): Promise<string> {
  const result = await runDockerCommand(argv, timeoutMs, 128 * 1024 * 1024);
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    const detail = result.spawnError?.message ?? result.stderr.slice(-1500);
    throw new Error(`${what} failed (exit ${result.exitCode}, timed out: ${result.timedOut}): ${detail}`);
  }
  return result.stdout.toString("utf8");
}

async function buildImage(setup: Setup, tag: string): Promise<void> {
  say(`docker build ${tag} (online; this runs the target's full build once)`);
  const result = await runDockerCommand(
    [
      "build",
      "--progress=plain",
      "--tag",
      tag,
      ...buildArguments(setup.config),
      "--file",
      join(setup.contextDir, "Dockerfile"),
      setup.contextDir,
    ],
    BUILD_TIMEOUT_MS,
    256 * 1024 * 1024,
  );
  writeFileSync(setup.logFile, `${result.stdout.toString("utf8")}\n${result.stderr}`);
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    throw new Error(`docker build failed (exit ${result.exitCode}); see ${setup.logFile.slice(setup.root.length + 1)}`);
  }
}

interface ImageFacts {
  readonly id: string;
  readonly sizeBytes: number;
  readonly created: string;
  readonly os: string;
  readonly architecture: string;
}

async function inspectImage(tag: string): Promise<ImageFacts> {
  const text = await docker(
    ["image", "inspect", "--format", "{{.Id}}|{{.Size}}|{{.Created}}|{{.Os}}|{{.Architecture}}", tag],
    SHORT_TIMEOUT_MS,
    "docker image inspect",
  );
  const [id, size, created, os, architecture] = text.trim().split("|");
  const sizeBytes = Number(size);
  if (!id || !/^sha256:[0-9a-f]{64}$/.test(id) || !Number.isSafeInteger(sizeBytes) || !created || !os || !architecture) {
    throw new Error("docker image inspect returned an unexpected answer");
  }
  return { id, sizeBytes, created, os, architecture };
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
  const tag = verifierImageTag(context.hashes);
  const baseReference = parseBaseImage(context.dockerfile);
  await buildImage(setup, tag);
  const facts = await inspectImage(tag);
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
    base: { reference: baseReference, digest: baseReference.slice(baseReference.indexOf("@") + 1) },
    contentHash: {
      short: context.hashes.shortHash,
      combinedSha256: context.hashes.combinedSha256,
      dockerfileSha256: context.hashes.dockerfileSha256,
      jobScriptSha256: context.hashes.jobScriptSha256,
      configSha256: context.hashes.configSha256,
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
  writeJsonAtomic(join(repositoryRoot(), "evidence", "verifier-image.json"), evidence);
  say(`wrote evidence/verifier-image.json for ${tag} (${facts.id})`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
