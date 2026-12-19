/**
 * Isolated verification container: finding Docker, building the one `docker run` command line, running it with
 * a hard timeout, and reading the single tar that the job script streams back. A strict tar reader and writer
 * live here too, because the source tree goes in as a tar and the results come out as one.
 *
 * Anything that goes wrong in the infrastructure (Docker missing, out of memory, timeout, truncated stream,
 * hostile archive) is reported as a distinct `infrastructure` result. It is never a test failure and never a kill.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute, join } from "node:path";
import { redactSecrets } from "../env.js";
import { writeFileAtomic } from "../fs/atomic.js";
import type { TargetConfig } from "../pit/target.js";

// ---------------------------------------------------------------------------------------------
// Finding Docker
// ---------------------------------------------------------------------------------------------

/** Environment variable that names the Docker executable (an absolute path to an existing file). */
export const DOCKER_VARIABLE = "GRAVEYARD_DOCKER";

const WINDOWS_DOCKER_LOCATIONS: readonly string[] = [
  String.raw`C:\Program Files\Docker\Docker\resources\bin\docker.exe`,
];
const POSIX_DOCKER_LOCATIONS: readonly string[] = [
  "/usr/bin/docker",
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
  "/Applications/Docker.app/Contents/Resources/bin/docker",
];

export interface DockerLookup {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
}

/**
 * Absolute path of the Docker CLI. It is never found through PATH, which may name writable directories.
 * GRAVEYARD_DOCKER wins when set (absolute, must exist); otherwise the first existing fixed install location.
 */
export function dockerExecutable(lookup: DockerLookup = {}): string {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const exists = lookup.exists ?? existsSync;
  const configured = env[DOCKER_VARIABLE];
  if (configured !== undefined && configured !== "") {
    if (!isAbsolute(configured)) {
      throw new Error(`${DOCKER_VARIABLE} must be an absolute path to the docker executable.`);
    }
    if (!exists(configured)) {
      throw new Error(`${DOCKER_VARIABLE} points to a file that does not exist.`);
    }
    return configured;
  }
  const locations = platform === "win32" ? WINDOWS_DOCKER_LOCATIONS : POSIX_DOCKER_LOCATIONS;
  const found = locations.find((location) => exists(location));
  if (found === undefined) {
    throw new Error(
      `Docker was not found in a fixed install location (${locations.join(", ")}). ` +
        `Install it there or set ${DOCKER_VARIABLE} to the absolute path of the docker executable.`,
    );
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Strict tar reader and writer (ustar, regular files and directories only)
// ---------------------------------------------------------------------------------------------

const BLOCK = 512;
const MAX_SEGMENT_LENGTH = 200;
const MAX_PATH_LENGTH = 400;
const MAX_DEPTH = 24;

export type TarErrorCode =
  | "truncated"
  | "malformed"
  | "unsafe-path"
  | "unsupported-entry"
  | "limit-exceeded"
  | "duplicate";

export class TarError extends Error {
  readonly code: TarErrorCode;

  constructor(code: TarErrorCode, message: string) {
    super(message);
    this.name = "TarError";
    this.code = code;
  }
}

export interface TarLimits {
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  /** Strict names: letters, digits and a few punctuation marks only, no leading dot. For files written to disk. */
  readonly strictNames: boolean;
}

/** Limits for a source tree: dot files such as `.mvn` and `.github` are normal there. */
export const SOURCE_TAR_LIMITS: TarLimits = {
  maxEntries: 20_000,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  strictNames: false,
};

/** Limits for what a container hands back. */
export const OUTPUT_TAR_LIMITS: TarLimits = {
  maxEntries: 20_000,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  strictNames: true,
};

/**
 * Limits for the output of the baseline phase only. It runs the unmodified target with its own tests and no candidate
 * code, and a full-matrix PIT report grows with mutations x covering tests. Phases that run candidate code keep
 * OUTPUT_TAR_LIMITS.
 */
export const BASELINE_OUTPUT_TAR_LIMITS: TarLimits = {
  maxEntries: OUTPUT_TAR_LIMITS.maxEntries,
  maxFileBytes: 768 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  strictNames: true,
};

/** Stdout cap for candidate-running phases: the archive total plus no slack. */
export const OUTPUT_MAX_STDOUT_BYTES = 256 * 1024 * 1024;

/** Stdout cap for the baseline phase: the baseline archive total plus room for tar headers and padding. */
export const BASELINE_MAX_STDOUT_BYTES = BASELINE_OUTPUT_TAR_LIMITS.maxTotalBytes + 16 * 1024 * 1024;

export interface TarEntry {
  /** Relative path with forward slashes, no leading "./" and no trailing "/". */
  readonly path: string;
  readonly type: "file" | "directory";
  /** Permission bits only (0o777 mask). */
  readonly mode: number;
  readonly data: Buffer;
}

const STRICT_SEGMENT = /^[A-Za-z0-9_$][A-Za-z0-9._$@+=,-]*$/;
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f\\:\ufffd]/;

function checkSegment(segment: string, strict: boolean, raw: string): void {
  const bad = (why: string): TarError => new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw)}: ${why}`);
  if (segment === "" || segment === "." || segment === "..") {
    throw bad("empty, '.' or '..' segment");
  }
  if (segment.length > MAX_SEGMENT_LENGTH) {
    throw bad("segment too long");
  }
  if (UNSAFE_CHARACTERS.test(segment)) {
    throw bad("control character, backslash, colon or invalid encoding");
  }
  if (strict && !STRICT_SEGMENT.test(segment)) {
    throw bad("segment holds characters outside the allowed set");
  }
}

/**
 * Validates and normalizes one archive path. Returns null for the archive root ("./"), which is skipped.
 * Absolute paths, parent segments, backslashes, drive letters and control characters are all refused.
 */
export function normalizeTarPath(raw: string, isDirectory: boolean, strict: boolean): string | null {
  if (raw.startsWith("/")) {
    throw new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw)}: absolute path`);
  }
  let path = raw.startsWith("./") ? raw.slice(2) : raw;
  if (path.endsWith("/")) {
    if (!isDirectory) {
      throw new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw)}: file name ends with '/'`);
    }
    path = path.slice(0, -1);
  }
  if (path === "" || path === ".") {
    if (isDirectory) {
      return null;
    }
    throw new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw)}: empty file name`);
  }
  if (path.length > MAX_PATH_LENGTH) {
    throw new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw.slice(0, 80))}: too long`);
  }
  const segments = path.split("/");
  if (segments.length > MAX_DEPTH) {
    throw new TarError("unsafe-path", `unsafe path ${JSON.stringify(raw)}: too deep`);
  }
  for (const segment of segments) {
    checkSegment(segment, strict, raw);
  }
  return path;
}

function asBuffer(data: Uint8Array): Buffer {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function readText(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function parseOctal(text: string, label: string, allowEmpty: boolean): number {
  const trimmed = text.trim();
  if (trimmed === "") {
    if (allowEmpty) {
      return 0;
    }
    throw new TarError("malformed", `tar header field ${label} is empty`);
  }
  if (!/^[0-7]{1,12}$/.test(trimmed)) {
    throw new TarError("malformed", `tar header field ${label} is not an octal number`);
  }
  return Number.parseInt(trimmed, 8);
}

function checksumOf(block: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) {
    sum += i >= 148 && i < 156 ? 32 : block.readUInt8(i);
  }
  return sum;
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  return buffer.subarray(offset, offset + BLOCK).every((byte) => byte === 0);
}

interface RawHeader {
  readonly rawPath: string;
  readonly isDirectory: boolean;
  readonly mode: number;
  readonly size: number;
}

function readHeader(block: Buffer): RawHeader {
  if (readText(block, 257, 5) !== "ustar") {
    throw new TarError("malformed", "tar header lacks the ustar marker");
  }
  const stored = parseOctal(readText(block, 148, 8), "checksum", false);
  if (stored !== checksumOf(block)) {
    throw new TarError("malformed", "tar header checksum mismatch");
  }
  const typeflag = block.readUInt8(156);
  const isFile = typeflag === 0x30 || typeflag === 0;
  const isDirectory = typeflag === 0x35;
  if (!isFile && !isDirectory) {
    throw new TarError(
      "unsupported-entry",
      `tar entry type ${JSON.stringify(String.fromCodePoint(typeflag))} is not accepted (links, devices and extension headers are refused)`,
    );
  }
  const name = readText(block, 0, 100);
  const prefix = readText(block, 345, 155);
  const size = parseOctal(readText(block, 124, 12), "size", false);
  if (isDirectory && size !== 0) {
    throw new TarError("malformed", "tar directory entry has a size");
  }
  return {
    rawPath: prefix === "" ? name : `${prefix}/${name}`,
    isDirectory,
    mode: parseOctal(readText(block, 100, 8), "mode", true) & 0o777,
    size,
  };
}

function assertTrailerIsZero(buffer: Buffer, from: number): void {
  if (!isZeroBlock(buffer, from)) {
    throw new TarError("malformed", "tar archive has data after its end marker");
  }
  for (let offset = from + BLOCK; offset < buffer.length; offset += BLOCK) {
    if (!buffer.subarray(offset, offset + BLOCK).every((byte) => byte === 0)) {
      throw new TarError("malformed", "tar archive has data after its end marker");
    }
  }
}

function assertNoConflicts(entries: readonly TarEntry[]): void {
  const seen = new Set<string>();
  const files = new Set<string>();
  for (const entry of entries) {
    const folded = entry.path.toLowerCase();
    if (seen.has(folded)) {
      throw new TarError("duplicate", `tar archive repeats the path ${JSON.stringify(entry.path)}`);
    }
    seen.add(folded);
    if (entry.type === "file") {
      files.add(folded);
    }
  }
  for (const entry of entries) {
    const segments = entry.path.toLowerCase().split("/");
    for (let i = 1; i < segments.length; i += 1) {
      if (files.has(segments.slice(0, i).join("/"))) {
        throw new TarError("duplicate", `tar path ${JSON.stringify(entry.path)} lies below a file`);
      }
    }
  }
}

/** True at the end marker, after checking that it is complete and followed by zero blocks only; false at a header. */
function atEndMarker(buffer: Buffer, offset: number): boolean {
  if (offset + BLOCK > buffer.length) {
    throw new TarError("truncated", "tar archive ends before its end marker");
  }
  if (!isZeroBlock(buffer, offset)) {
    return false;
  }
  if (offset + 2 * BLOCK > buffer.length) {
    throw new TarError("truncated", "tar archive ends inside its end marker");
  }
  assertTrailerIsZero(buffer, offset + BLOCK);
  return true;
}

function assertWithinLimits(header: RawHeader, entryCount: number, total: number, limits: TarLimits): void {
  if (entryCount >= limits.maxEntries) {
    throw new TarError("limit-exceeded", `tar archive holds more than ${limits.maxEntries} entries`);
  }
  if (header.size > limits.maxFileBytes || total + header.size > limits.maxTotalBytes) {
    throw new TarError("limit-exceeded", "tar archive is larger than the allowed size");
  }
}

/**
 * Reads a whole tar archive. Only regular files and directories are accepted; links, devices, extension headers,
 * absolute or parent paths, duplicates, oversized members and a missing end marker are all errors.
 */
export function readTar(archive: Uint8Array, limits: TarLimits = OUTPUT_TAR_LIMITS): TarEntry[] {
  const buffer = asBuffer(archive);
  const entries: TarEntry[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    if (atEndMarker(buffer, offset)) {
      break;
    }
    const header = readHeader(buffer.subarray(offset, offset + BLOCK));
    assertWithinLimits(header, entries.length, total, limits);
    const dataStart = offset + BLOCK;
    const padded = Math.ceil(header.size / BLOCK) * BLOCK;
    if (dataStart + padded > buffer.length) {
      throw new TarError("truncated", "tar archive ends inside a file");
    }
    total += header.size;
    const path = normalizeTarPath(header.rawPath, header.isDirectory, limits.strictNames);
    if (path !== null) {
      entries.push({
        path,
        type: header.isDirectory ? "directory" : "file",
        mode: header.mode,
        data: buffer.subarray(dataStart, dataStart + header.size),
      });
    }
    offset = dataStart + padded;
  }
  assertNoConflicts(entries);
  return entries;
}

export interface TarInputEntry {
  readonly path: string;
  readonly type: "file" | "directory";
  readonly mode: number;
  readonly data: Uint8Array;
}

/** Fixed modification time so the same tree always gives the same bytes. */
const TAR_MTIME = 946_684_800;

function putText(block: Buffer, offset: number, value: string): void {
  block.write(value, offset, "utf8");
}

function putOctal(block: Buffer, offset: number, length: number, value: number): void {
  putText(block, offset, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

function splitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) {
    return { name: path, prefix: "" };
  }
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (name !== "" && Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return { name, prefix };
    }
  }
  throw new TarError("unsafe-path", `path ${JSON.stringify(path)} does not fit a ustar header`);
}

function buildHeader(entry: TarInputEntry): Buffer {
  const isDirectory = entry.type === "directory";
  const { name, prefix } = splitName(isDirectory ? `${entry.path}/` : entry.path);
  const block = Buffer.alloc(BLOCK);
  putText(block, 0, name);
  putOctal(block, 100, 8, entry.mode & 0o777);
  putOctal(block, 108, 8, 0);
  putOctal(block, 116, 8, 0);
  putOctal(block, 124, 12, isDirectory ? 0 : entry.data.length);
  putOctal(block, 136, 12, TAR_MTIME);
  putText(block, 148, "        ");
  block.writeUInt8(isDirectory ? 0x35 : 0x30, 156);
  putText(block, 257, "ustar\0");
  putText(block, 263, "00");
  putText(block, 345, prefix);
  putText(block, 148, `${checksumOf(block).toString(8).padStart(6, "0")}\0 `);
  return block;
}

/** Writes a ustar archive. Paths are validated with the same rules the reader applies (dot files allowed). */
export function writeTar(entries: readonly TarInputEntry[]): Buffer {
  const parts: Buffer[] = [];
  const checked: TarEntry[] = [];
  for (const entry of entries) {
    const path = normalizeTarPath(entry.path, entry.type === "directory", false);
    if (path === null) {
      throw new TarError("unsafe-path", "the archive root cannot be written as an entry");
    }
    const data = entry.type === "directory" ? Buffer.alloc(0) : asBuffer(entry.data);
    checked.push({ path, type: entry.type, mode: entry.mode, data });
    parts.push(buildHeader({ path, type: entry.type, mode: entry.mode, data }));
    if (data.length > 0) {
      parts.push(data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
    }
  }
  assertNoConflicts(checked);
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------
// The docker run command line
// ---------------------------------------------------------------------------------------------

export const PHASES = ["original", "suite", "pit", "baseline"] as const;
export type PhaseName = (typeof PHASES)[number];

export const CONTAINER_USER = "10001";
export const JOB_SCRIPT = "/opt/verifier/job.sh";

const CLASS_NAME = /^[A-Za-z_]\w*$/;
const METHOD_LIST = /^[A-Za-z_]\w*(,[A-Za-z_]\w*)*$/;
const CLASS_PATTERN_LIST = /^[A-Za-z0-9_.$*]+(,[A-Za-z0-9_.$*]+)*$/;
const IMAGE_REFERENCE = /^(?:sha256:[0-9a-f]{64}|graveyard-verifier:[0-9a-f]{12})$/;

/** The `original` phase takes a class and, optionally, the new methods to run one by one; `pit` takes class patterns. */
function argumentCounts(phase: PhaseName): { min: number; max: number } {
  if (phase === "original") {
    return { min: 1, max: 2 };
  }
  return phase === "pit" ? { min: 1, max: 1 } : { min: 0, max: 0 };
}

/** Throws for arguments the job script would not accept. This is a caller bug, not an infrastructure failure. */
export function validatePhaseArguments(phase: PhaseName, args: readonly string[]): void {
  const { min, max } = argumentCounts(phase);
  if (args.length < min || args.length > max) {
    const expected = min === max ? String(min) : `${min} to ${max}`;
    throw new Error(`phase ${phase} takes ${expected} argument(s), got ${args.length}`);
  }
  const [value, methods] = args;
  if (value === undefined) {
    return;
  }
  const pattern = phase === "original" ? CLASS_NAME : CLASS_PATTERN_LIST;
  if (!pattern.test(value)) {
    throw new Error(`phase ${phase} argument ${JSON.stringify(value)} is not a plain class name or class pattern`);
  }
  if (methods !== undefined && !METHOD_LIST.test(methods)) {
    throw new Error(`phase ${phase} argument ${JSON.stringify(methods)} is not a comma separated list of plain method names`);
  }
}

// ---------------------------------------------------------------------------------------------
// Resource limits
// ---------------------------------------------------------------------------------------------

export const VERIFY_CPUS_VARIABLE = "GRAVEYARD_VERIFY_CPUS";
export const VERIFY_MEMORY_VARIABLE = "GRAVEYARD_VERIFY_MEMORY_MB";
export const DEFAULT_MEMORY_MB = 2500;
/** Below this the /work tmpfs and the JVMs no longer fit next to each other. */
export const MIN_MEMORY_MB = 1536;
export const MAX_MEMORY_MB = 1_048_576;
const DEFAULT_MAX_CPUS = 4;
const MIN_CPUS = 0.01;
const WORK_TMPFS_MAX_MB = 1500;
const TMP_TMPFS_MB = 64;
/** The share of the memory limit the /work tmpfs may take; the rest is for the JVMs. */
const WORK_TMPFS_SHARE = 0.6;

export interface VerifierLimits {
  /** CPUs the container may use; Docker refuses a value above the host's CPU count. */
  readonly cpus: number;
  readonly memoryMb: number;
}

function configured(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function parseCpus(text: string, available: number): number {
  const cpus = /^\d{1,3}(?:\.\d{1,2})?$/.test(text) ? Number(text) : Number.NaN;
  if (!(cpus >= MIN_CPUS && cpus <= available)) {
    throw new Error(`${VERIFY_CPUS_VARIABLE} must be a number from ${MIN_CPUS} to ${available} (the CPUs of this host), got ${JSON.stringify(text)}`);
  }
  return cpus;
}

function parseMemoryMb(text: string): number {
  const memory = /^\d{1,7}$/.test(text) ? Number(text) : Number.NaN;
  if (!(memory >= MIN_MEMORY_MB && memory <= MAX_MEMORY_MB)) {
    throw new Error(`${VERIFY_MEMORY_VARIABLE} must be a whole number of MiB from ${MIN_MEMORY_MB} to ${MAX_MEMORY_MB}, got ${JSON.stringify(text)}`);
  }
  return memory;
}

/**
 * The container's CPU and memory limits: GRAVEYARD_VERIFY_CPUS (default: the host's CPUs, at most 4) and
 * GRAVEYARD_VERIFY_MEMORY_MB (default 2500). A malformed or out-of-range value throws; nothing is silently clamped.
 */
export function verifierLimits(env: NodeJS.ProcessEnv = process.env, availableCpus: number = availableParallelism()): VerifierLimits {
  const cpusText = configured(env, VERIFY_CPUS_VARIABLE);
  const memoryText = configured(env, VERIFY_MEMORY_VARIABLE);
  return {
    cpus: cpusText === undefined ? Math.min(DEFAULT_MAX_CPUS, availableCpus) : parseCpus(cpusText, availableCpus),
    memoryMb: memoryText === undefined ? DEFAULT_MEMORY_MB : parseMemoryMb(memoryText),
  };
}

/** Size of the /work tmpfs: at most 1500 MiB and at most 60% of the memory limit, which tmpfs pages count against. */
export function workTmpfsMb(memoryMb: number): number {
  return Math.min(WORK_TMPFS_MAX_MB, Math.floor(memoryMb * WORK_TMPFS_SHARE));
}

/** Every `docker run` flag that confines the job, in the order they are passed. */
export function isolationFlags(limits: VerifierLimits = verifierLimits()): string[] {
  return [
    "--rm",
    "-i",
    "--entrypoint",
    "bash",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--memory",
    `${limits.memoryMb}m`,
    "--memory-swap",
    `${limits.memoryMb}m`,
    "--cpus",
    String(limits.cpus),
    "--user",
    CONTAINER_USER,
    "--tmpfs",
    `/work:rw,exec,size=${workTmpfsMb(limits.memoryMb)}m,uid=${CONTAINER_USER},mode=0700`,
    "--tmpfs",
    `/tmp:rw,exec,size=${TMP_TMPFS_MB}m`,
    "-e",
    "HOME=/work/tmp",
  ];
}

export function dockerRunArgv(
  containerName: string,
  imageId: string,
  phase: PhaseName,
  args: readonly string[],
  limits: VerifierLimits = verifierLimits(),
): string[] {
  if (!IMAGE_REFERENCE.test(imageId)) {
    throw new Error("image must be a sha256 image id or a graveyard-verifier:<12 hex> tag");
  }
  validatePhaseArguments(phase, args);
  return ["run", "--name", containerName, ...isolationFlags(limits), imageId, JOB_SCRIPT, phase, ...args];
}

// ---------------------------------------------------------------------------------------------
// Running a command
// ---------------------------------------------------------------------------------------------

export interface RawRunRequest {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly stdin: Uint8Array | null;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
}

export interface RawRun {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: Buffer;
  readonly stdoutTruncated: boolean;
  /** The last `maxStderrBytes` characters of standard error. */
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Set when the process could not be started. */
  readonly spawnError: { readonly code: string | null; readonly message: string } | null;
  readonly durationMs: number;
}

export type DockerRunner = (request: RawRunRequest) => Promise<RawRun>;

function failedToStart(error: unknown, started: number): RawRun {
  const code = (error as NodeJS.ErrnoException).code ?? null;
  return {
    exitCode: null,
    signal: null,
    stdout: Buffer.alloc(0),
    stdoutTruncated: false,
    stderr: "",
    timedOut: false,
    spawnError: { code, message: error instanceof Error ? error.message : String(error) },
    durationMs: Date.now() - started,
  };
}

/** Runs a process with an argv array and no shell. Output is bounded; a timeout kills the child. */
export const spawnRunner: DockerRunner = (request) =>
  new Promise<RawRun>((resolve) => {
    const started = Date.now();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(request.executable, [...request.argv], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      resolve(failedToStart(error, started));
      return;
    }
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let truncated = false;
    let timedOut = false;
    let stderr = "";
    let settled = false;
    const finish = (exitCode: number | null, signal: string | null, spawnError: RawRun["spawnError"]): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(chunks),
        stdoutTruncated: truncated,
        stderr,
        timedOut,
        spawnError,
        durationMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, request.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) {
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > request.maxStdoutBytes) {
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-request.maxStderrBytes);
    });
    // The container may exit before it has read all of stdin; that is reported through the exit code.
    child.stdin?.on("error", () => undefined);
    child.on("error", (error) => {
      finish(null, null, { code: (error as NodeJS.ErrnoException).code ?? null, message: error.message });
    });
    child.on("close", (exitCode, signal) => finish(exitCode, signal, null));
    if (request.stdin === null) {
      child.stdin?.end();
    } else {
      child.stdin?.end(request.stdin);
    }
  });

// ---------------------------------------------------------------------------------------------
// Phase results
// ---------------------------------------------------------------------------------------------

export const INFRASTRUCTURE_REASONS = [
  "docker-missing",
  "docker-error",
  "timeout",
  "out-of-memory",
  "output-too-large",
  "truncated-stream",
  "malformed-archive",
  "malformed-output",
  "job-failed",
] as const;
export type InfrastructureReason = (typeof INFRASTRUCTURE_REASONS)[number];

export interface PhaseStep {
  readonly name: string;
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface PhaseFile {
  /** Path inside the phase output, forward slashes. */
  readonly path: string;
  readonly data: Buffer;
  readonly sha256: string;
}

export interface PhaseCompleted {
  readonly kind: "completed";
  readonly phase: PhaseName;
  readonly containerName: string;
  readonly durationMs: number;
  readonly steps: readonly PhaseStep[];
  readonly files: readonly PhaseFile[];
  readonly stderrTail: string;
}

export interface PhaseInfrastructureFailure {
  readonly kind: "infrastructure";
  readonly phase: PhaseName;
  readonly reason: InfrastructureReason;
  readonly message: string;
  readonly containerName: string;
  readonly durationMs: number;
  readonly stderrTail: string;
}

export type PhaseResult = PhaseCompleted | PhaseInfrastructureFailure;

export interface RunPhaseInput {
  readonly phase: PhaseName;
  readonly args: readonly string[];
  readonly sourceTar: Uint8Array;
  readonly imageId: string;
  readonly timeoutMs: number;
  /** Directory that receives the extracted results. */
  readonly outDir: string;
}

export interface DockerDeps {
  readonly executable: () => string;
  readonly run: DockerRunner;
  /** Unique text for the container name. */
  readonly uniqueSuffix: () => string;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly limits: TarLimits;
  /** Stdout cap of the baseline phase only. */
  readonly baselineMaxStdoutBytes: number;
  /** Archive limits of the baseline phase only. */
  readonly baselineLimits: TarLimits;
  /** CPU and memory limits of the container; read for every run so a bad setting is reported where it is used. */
  readonly resources: () => VerifierLimits;
}

export function defaultDockerDeps(): DockerDeps {
  return {
    executable: () => dockerExecutable(),
    run: spawnRunner,
    uniqueSuffix: () => randomBytes(6).toString("hex"),
    maxStdoutBytes: OUTPUT_MAX_STDOUT_BYTES,
    maxStderrBytes: 64 * 1024,
    limits: OUTPUT_TAR_LIMITS,
    baselineMaxStdoutBytes: BASELINE_MAX_STDOUT_BYTES,
    baselineLimits: BASELINE_OUTPUT_TAR_LIMITS,
    resources: () => verifierLimits(),
  };
}

export function sha256OfBytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const STATUS_KEYS = ["phase", "steps"];
const STEP_KEYS = ["name", "exitCode", "durationMs"];
const STEP_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStep(value: unknown): PhaseStep {
  if (!isPlainRecord(value) || !hasExactKeys(value, STEP_KEYS)) {
    throw new Error("a step must have exactly name, exitCode and durationMs");
  }
  const { name, exitCode, durationMs } = value;
  if (typeof name !== "string" || !STEP_NAME.test(name)) {
    throw new Error("a step name is not valid");
  }
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
    throw new Error(`step ${name} has an invalid exit code`);
  }
  if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error(`step ${name} has an invalid duration`);
  }
  return { name, exitCode, durationMs };
}

/** Strictly parses /work/out/status.json. Throws on anything unexpected. */
export function parseStatusJson(text: string, phase: PhaseName): PhaseStep[] {
  const parsed: unknown = JSON.parse(text);
  if (!isPlainRecord(parsed) || !hasExactKeys(parsed, STATUS_KEYS)) {
    throw new Error("status.json must have exactly phase and steps");
  }
  if (parsed["phase"] !== phase) {
    throw new Error(`status.json is for phase ${JSON.stringify(parsed["phase"])}, expected ${phase}`);
  }
  const steps = parsed["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("status.json steps must be an array");
  }
  const result = steps.map(readStep);
  if (new Set(result.map((s) => s.name)).size !== result.length) {
    throw new Error("status.json repeats a step name");
  }
  return result;
}

export function stepOf(result: PhaseCompleted, name: string): PhaseStep | undefined {
  return result.steps.find((s) => s.name === name);
}

export function fileOf(result: PhaseCompleted, path: string): PhaseFile | undefined {
  return result.files.find((f) => f.path === path);
}

export function filesUnder(result: PhaseCompleted, directory: string): PhaseFile[] {
  const prefix = `${directory}/`;
  return result.files.filter((f) => f.path.startsWith(prefix));
}

function infrastructure(
  phase: PhaseName,
  reason: InfrastructureReason,
  message: string,
  context: { containerName: string; durationMs: number; stderr: string },
): PhaseInfrastructureFailure {
  return {
    kind: "infrastructure",
    phase,
    reason,
    message: redactSecrets(message),
    containerName: context.containerName,
    durationMs: context.durationMs,
    stderrTail: redactSecrets(context.stderr.slice(-2000)),
  };
}

function classifyAbnormalRun(raw: RawRun): { reason: InfrastructureReason; message: string } | null {
  if (raw.spawnError !== null) {
    const missing = raw.spawnError.code === "ENOENT";
    return {
      reason: missing ? "docker-missing" : "docker-error",
      message: `could not start docker: ${raw.spawnError.message}`,
    };
  }
  if (raw.timedOut) {
    return { reason: "timeout", message: "the container did not finish within the time limit and was killed" };
  }
  if (raw.stdoutTruncated) {
    return { reason: "output-too-large", message: "the container produced more output than allowed" };
  }
  if (raw.exitCode === 137) {
    return { reason: "out-of-memory", message: "the container was killed (exit 137), most likely out of memory" };
  }
  if (raw.exitCode !== 0) {
    const docker = raw.exitCode === 125 || raw.exitCode === 126 || raw.exitCode === 127;
    const exited = raw.exitCode ?? `signal ${raw.signal}`;
    return {
      reason: docker ? "docker-error" : "job-failed",
      message: `docker run exited with ${exited}`,
    };
  }
  return null;
}

/** Each file gets its own copy, so the whole archive buffer is not kept alive by a view into it. */
function toPhaseFiles(entries: readonly TarEntry[]): PhaseFile[] {
  return entries
    .filter((e) => e.type === "file")
    .map((e) => {
      const data = Buffer.from(e.data);
      return { path: e.path, data, sha256: sha256OfBytes(data) };
    });
}

function writeFiles(outDir: string, files: readonly PhaseFile[]): void {
  for (const file of files) {
    // Names were validated by the strict tar reader: plain segments, no dots first, no parents.
    writeFileAtomic(join(outDir, ...file.path.split("/")), file.data);
  }
}

async function removeContainer(deps: DockerDeps, executable: string, name: string): Promise<void> {
  try {
    await deps.run({
      executable,
      argv: ["rm", "-f", name],
      stdin: null,
      timeoutMs: 30_000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
    });
  } catch {
    // The container is usually gone already because of --rm.
  }
}

interface Context {
  readonly containerName: string;
  readonly durationMs: number;
  readonly stderr: string;
}

/** Holds the output archive so that `readOutput` can drop it as soon as the files are extracted. */
interface ArchiveHolder {
  bytes: Buffer | null;
}

function readOutput(
  phase: PhaseName,
  archive: ArchiveHolder,
  deps: DockerDeps,
  context: Context,
): { files: PhaseFile[]; steps: PhaseStep[] } | PhaseInfrastructureFailure {
  const limits = phase === "baseline" ? deps.baselineLimits : deps.limits;
  let files: PhaseFile[];
  try {
    files = toPhaseFiles(readTar(archive.bytes ?? Buffer.alloc(0), limits));
  } catch (error) {
    if (!(error instanceof TarError)) {
      throw error;
    }
    const reason = error.code === "truncated" ? "truncated-stream" : "malformed-archive";
    return infrastructure(phase, reason, `output archive rejected: ${error.message}`, context);
  } finally {
    archive.bytes = null;
  }
  const status = files.find((f) => f.path === "status.json");
  if (status === undefined) {
    return infrastructure(phase, "malformed-output", "the output holds no status.json", context);
  }
  try {
    return { files, steps: parseStatusJson(status.data.toString("utf8"), phase) };
  } catch (error) {
    return infrastructure(
      phase,
      "malformed-output",
      `status.json rejected: ${error instanceof Error ? error.message : String(error)}`,
      context,
    );
  }
}

/**
 * Runs one verification phase in a fresh container: the source tar goes in on stdin, one tar comes back on
 * stdout and is extracted into `outDir`. Never throws for a problem of the container, only for a caller bug
 * (bad phase arguments or image name) or a host failure writing the results.
 */
export async function runPhase(input: RunPhaseInput, deps: DockerDeps = defaultDockerDeps()): Promise<PhaseResult> {
  const containerName = `gs-verify-${input.phase}-${deps.uniqueSuffix()}`;
  const argv = dockerRunArgv(containerName, input.imageId, input.phase, input.args, deps.resources());
  let executable: string;
  try {
    executable = deps.executable();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return infrastructure(input.phase, "docker-missing", message, { containerName, durationMs: 0, stderr: "" });
  }
  const maxStdoutBytes = input.phase === "baseline" ? deps.baselineMaxStdoutBytes : deps.maxStdoutBytes;
  let raw = await deps.run({
    executable,
    argv,
    stdin: input.sourceTar,
    timeoutMs: input.timeoutMs,
    maxStdoutBytes,
    maxStderrBytes: deps.maxStderrBytes,
  });
  // Move the archive out of `raw` so that it is the only reference and can be freed once extracted.
  const archive: ArchiveHolder = { bytes: raw.stdout };
  raw = { ...raw, stdout: Buffer.alloc(0) };
  const context: Context = { containerName, durationMs: raw.durationMs, stderr: raw.stderr };
  const abnormal = classifyAbnormalRun(raw);
  if (abnormal !== null) {
    await removeContainer(deps, executable, containerName);
    return infrastructure(input.phase, abnormal.reason, abnormal.message, context);
  }
  const output = readOutput(input.phase, archive, deps, context);
  if ("kind" in output) {
    return output;
  }
  writeFiles(input.outDir, output.files);
  return {
    kind: "completed",
    phase: input.phase,
    containerName,
    durationMs: raw.durationMs,
    steps: output.steps,
    files: output.files,
    stderrTail: redactSecrets(raw.stderr.slice(-2000)),
  };
}

/** Runs a short docker command (build, inspect, rm) and returns its result without interpreting it. */
export function runDockerCommand(argv: readonly string[], timeoutMs: number, maxStdoutBytes = 16 * 1024 * 1024): Promise<RawRun> {
  return spawnRunner({
    executable: dockerExecutable(),
    argv,
    stdin: null,
    timeoutMs,
    maxStdoutBytes,
    maxStderrBytes: 64 * 1024,
  });
}

// ---------------------------------------------------------------------------------------------
// Image inputs
// ---------------------------------------------------------------------------------------------

export const VERIFIER_IMAGE_REPOSITORY = "graveyard-verifier";

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function singleQuoted(value: string): string {
  if (value.includes("'")) {
    throw new Error("a configuration value must not hold a single quote");
  }
  return `'${value}'`;
}

/** The settings file copied into the image and read by job.sh. Built only from the validated target config. */
export function verifierConfigEnv(config: TargetConfig): string {
  const lines: ReadonlyArray<readonly [string, string]> = [
    ["PIT_VERSION", config.pitVersion],
    ["PIT_JUNIT5_PLUGIN_VERSION", config.pitJunit5PluginVersion],
    ["COMMONS_TEXT_VERSION", config.commonsTextVersion],
    ["COMMONS_LANG3_VERSION", config.commonsLang3Version],
    ["THREADS", String(config.threads)],
    ["FULL_MUTATION_MATRIX", String(config.fullMutationMatrix)],
    ["MUTATORS", config.mutators],
    ["TARGET_TESTS", config.targetTests],
    ["TARGET_CLASSES", config.targetClasses.join(",")],
  ];
  const body = lines.map(([key, value]) => `${key}=${singleQuoted(value)}`).join("\n");
  return `${body}\n`;
}

export interface VerifierImageInputs {
  readonly dockerfile: string;
  readonly jobScript: string;
  readonly configEnv: string;
}

export interface VerifierImageHashes {
  /** The first 12 hex digits of the combined hash; this is the image tag. */
  readonly shortHash: string;
  readonly combinedSha256: string;
  readonly dockerfileSha256: string;
  readonly jobScriptSha256: string;
  readonly configSha256: string;
}

function sha256OfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Content hash of what defines the image. Line endings are normalized so Windows and Linux agree. */
export function verifierImageHashes(inputs: VerifierImageInputs): VerifierImageHashes {
  const dockerfileSha256 = sha256OfText(normalizeLineEndings(inputs.dockerfile));
  const jobScriptSha256 = sha256OfText(normalizeLineEndings(inputs.jobScript));
  const configSha256 = sha256OfText(normalizeLineEndings(inputs.configEnv));
  const combinedSha256 = sha256OfText(JSON.stringify([dockerfileSha256, jobScriptSha256, configSha256]));
  return { shortHash: combinedSha256.slice(0, 12), combinedSha256, dockerfileSha256, jobScriptSha256, configSha256 };
}

export function verifierImageTag(hashes: VerifierImageHashes): string {
  return `${VERIFIER_IMAGE_REPOSITORY}:${hashes.shortHash}`;
}

/** The pinned base image of a Dockerfile (`ARG BASE_IMAGE=repo@sha256:...`). Throws when it is not digest-pinned. */
export function parseBaseImage(dockerfile: string): string {
  const match = /^ARG BASE_IMAGE=([a-z0-9./_-]+@sha256:[0-9a-f]{64})\s*$/m.exec(dockerfile);
  if (match?.[1] === undefined) {
    throw new Error("the Dockerfile must pin its base image by digest: ARG BASE_IMAGE=<repository>@sha256:<64 hex>");
  }
  return match[1];
}

export { normalizeLineEndings };
