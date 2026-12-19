/**
 * The restricted Writer: one headless Tirion run that may create or edit exactly ONE test file in a disposable
 * checkout of the pinned base commit.
 *
 * The checkout is a detached git worktree of the target inside the attempt directory (no network transport, hooks
 * disabled for every git call).
 *
 * Containment, in layers (the plan's "privilege boundary" for the Writer):
 *  1. A per-run settings file (TIRION_SETTINGS_PATH) copies the user's provider, model and role sections and adds a
 *     manual-access permission set that allows Edit of that one path and denies shell, production edits, pom.xml,
 *     network and web fetches.
 *  2. Run flags: manual access, fail on any permission prompt, no subagents, no memory writes, an explicit tool
 *     allowlist, a timeout and a model-request cap. Standard input is closed. ANTHROPIC_BASE_URL is removed from the
 *     child environment.
 *  3. Afterwards the checkout is inspected with `git status` and `git diff`: exactly the one permitted file may
 *     differ, it must be a regular file inside the checkout, and the repository's hooks and config must be untouched.
 *     Exit code 0 is never proof of work; a missing or unchanged file is a rejection.
 *
 * Nothing here executes the generated test. The checkout is deleted afterwards, only ever inside `attemptDir`.
 */
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { compareCodeUnits } from "../compare.js";
import { writeFileAtomic } from "../fs/atomic.js";
import type { Candidate, CostRecord, CostSource, CallOutcome, Cluster, TestBrief } from "../contracts.js";
import { redactSecrets, tirionChildEnv } from "../env.js";
import { servedModels } from "../evidence/tirion-session.js";
import { isRecord } from "../json.js";
import { gitExecutable } from "../tools/executables.js";
import { KILL_SETTLE_MS, signalProcessTree, TERM_GRACE_MS } from "./process-control.js";

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

/** A sanitized view of one Tirion tool call, for live display. */
export interface WriterToolEvent {
  readonly tool: string;
  readonly path: string | null;
  /** Code or patch text the tool was given, redacted and clipped; null when the call carries none. */
  readonly code: string | null;
}

export interface TirionRunSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly onStdoutLine: (line: string) => void;
}

export interface TirionRunOutcome {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stderr: string;
  /** Set when the process could not be started at all. */
  readonly spawnError: string | null;
}

/** Starts Tirion. Replaceable so tests never need the real CLI. */
export type TirionRunner = (spec: TirionRunSpec) => Promise<TirionRunOutcome>;

export interface WriteTestInput {
  readonly itemId: string;
  /** Local clone of the target. It is only read: the checkout is a separate clone inside `attemptDir`. */
  readonly targetRepo: string;
  readonly baseCommit: string;
  readonly cluster: Cluster;
  readonly brief: TestBrief;
  /** Accepted earlier tests of the same class, placed in the checkout before Tirion starts; null for a new class. */
  readonly previousContent: string | null;
  /** Failure reasons of the previous round, if any. */
  readonly feedback: readonly string[];
  /** 1 to 3. */
  readonly round: number;
  /** Absolute directory for this attempt. Everything the Writer creates lives inside it. */
  readonly attemptDir: string;
  readonly timeoutSeconds?: number;
  readonly maxModelRequests?: number;
  readonly onEvent?: (event: WriterToolEvent) => void;
  readonly runner?: TirionRunner;
  readonly tirionPath?: string;
  readonly userSettingsPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export const WRITER_FAILURE_KINDS = [
  "invalid_input",
  "checkout_failed",
  "settings_failed",
  "tirion_failed",
  "timeout",
  "invalid_output",
  "no_change",
  "forbidden_change",
] as const;
export type WriterFailureKind = (typeof WRITER_FAILURE_KINDS)[number];

export type WriteTestResult =
  | {
      readonly ok: true;
      readonly candidate: Candidate;
      readonly cost: CostRecord;
      /** The only file that changed, repository-relative. */
      readonly changedFiles: readonly string[];
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly kind: WriterFailureKind;
      readonly reason: string;
      /** Spend of the run, when Tirion got far enough to report it. A failed run still costs money. */
      readonly cost: CostRecord | null;
    };

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_SECONDS = 600;
/**
 * Tirion has no dollar cap, only a request cap and a timeout, so a round is bounded by both: at most this many model
 * requests (--max-model-requests) and DEFAULT_TIMEOUT_SECONDS.
 */
export const DEFAULT_MAX_MODEL_REQUESTS = 12;
/** What one Writer round reserves in the budget before it starts (configurable with --writer-round-usd). */
export const WRITER_ROUND_RESERVE_USD = 0.5;
/** Tools Tirion may call: reading and writing files, no shell. */
export const ALLOWED_TOOLS = ["read_slice", "grep", "glob", "write_file", "apply_patch"] as const;
export const DENIED_PERMISSIONS = ["Bash(*)", "Edit(src/main/**)", "Edit(pom.xml)", "Net(*)", "WebFetch(*)"] as const;
/**
 * Places that hold credentials, denied to the Read tool as a second line behind the allowlisted environment: Tirion
 * supports `Read(...)` deny rules (path patterns, `~` is the home directory).
 */
export const SENSITIVE_READS = [
  "~/.ssh/**",
  "~/.aws/**",
  "~/.gnupg/**",
  "~/.docker/**",
  "~/.config/**",
  "~/.netrc",
  "~/.npmrc",
  "~/.git-credentials",
] as const;

const KILL_GRACE_MS = 60_000;
const MAX_TEST_BYTES = 256 * 1024;
const MAX_EVENT_CODE_CHARS = 8000;
const MAX_FEEDBACK_ITEMS = 8;
const MAX_FEEDBACK_CHARS = 2000;
const GIT_TIMEOUT_MS = 120_000;
const COMMIT = /^[0-9a-f]{40}$/;
const CLASS_NAME = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\$[A-Za-z0-9_$]+)?$/;
const WANTED_SECTIONS = ["provider_profiles", "model_profiles", "roles"] as const;
const TIRION_VARIABLE = "GRAVEYARD_TIRION";

// ---------------------------------------------------------------------------------------------
// Names and paths
// ---------------------------------------------------------------------------------------------

/** Outer class of a PIT class name (`a.b.C$D` gives `a.b.C`). */
function outerClass(className: string): string {
  const dollar = className.indexOf("$");
  return dollar < 0 ? className : className.slice(0, dollar);
}

/** Simple name of the new test class for a production class. */
export function testClassNameFor(className: string): string {
  const outer = outerClass(className);
  return `${outer.slice(outer.lastIndexOf(".") + 1)}GraveyardTest`;
}

/** The one repository-relative file the Writer may touch: src/test/java/<package>/<Class>GraveyardTest.java. */
export function testPathFor(className: string): string {
  if (!CLASS_NAME.test(className)) {
    throw new Error(`Class name ${JSON.stringify(className)} is not a plain Java class name.`);
  }
  const outer = outerClass(className);
  const packageDir = outer.includes(".") ? outer.slice(0, outer.lastIndexOf(".")).replaceAll(".", "/") : "";
  const file = `${testClassNameFor(className)}.java`;
  return packageDir === "" ? `src/test/java/${file}` : `src/test/java/${packageDir}/${file}`;
}

export interface TirionLookup {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
  readonly home?: string;
}

/**
 * Absolute path of the Tirion executable, never found through PATH. GRAVEYARD_TIRION wins (absolute, must exist);
 * otherwise the fixed per-user install location of the platform.
 */
export function tirionExecutable(lookup: TirionLookup = {}): string {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const exists = lookup.exists ?? existsSync;
  const home = lookup.home ?? homedir();
  const configured = env[TIRION_VARIABLE];
  if (configured !== undefined && configured !== "") {
    if (!isAbsolute(configured) || !exists(configured)) {
      throw new Error(`${TIRION_VARIABLE} must be an absolute path to an existing Tirion executable.`);
    }
    return configured;
  }
  const local = env["LOCALAPPDATA"];
  const locations =
    platform === "win32"
      ? [join(local === undefined || local === "" ? join(home, "AppData", "Local") : local, "Programs", "tirion", "tirion.exe")]
      : [join(home, ".local", "bin", "tirion"), "/usr/local/bin/tirion", "/opt/homebrew/bin/tirion"];
  const found = locations.find((location) => exists(location));
  if (found === undefined) {
    throw new Error(`Tirion was not found in ${locations.join(", ")}. Install it there or set ${TIRION_VARIABLE} to its absolute path.`);
  }
  return found;
}

/** The user's Tirion settings file: LOCALAPPDATA on Windows, $TIRION_HOME/config elsewhere, defaulting to ~/.tirion/config (Linux) or the macOS application support directory. */
export function userSettingsPath(lookup: TirionLookup = {}): string {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const home = lookup.home ?? homedir();
  const file = "user-settings.toml";
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"];
    return join(local === undefined || local === "" ? join(home, "AppData", "Local") : local, "Tirion", "config", file);
  }
  const tirionHome = env["TIRION_HOME"];
  if (tirionHome !== undefined && tirionHome !== "") {
    return join(tirionHome, "config", file);
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Tirion", "config", file);
  }
  // Linux (verified with Tirion 0.5.0.983 on Ubuntu): TIRION_HOME defaults to ~/.tirion; XDG_CONFIG_HOME is never read.
  return join(home, ".tirion", "config", file);
}

// ---------------------------------------------------------------------------------------------
// Settings file
// ---------------------------------------------------------------------------------------------

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

/**
 * The text between the brackets of a TOML table header line (`[name]`, `[[name]]`, with an optional trailing
 * comment), trimmed, or null when the line is not a table header. A linear scan: the same lines as
 * /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/ without its backtracking.
 */
export function tableHeaderName(line: string): string | null {
  const body = line.trimStart();
  if (!body.startsWith("[")) {
    return null;
  }
  const doubled = body.startsWith("[[");
  const close = body.indexOf("]", doubled ? 2 : 1);
  if (close < 0) {
    return null;
  }
  // "[[]" reads as a single bracket around the name "[".
  const nameStart = doubled ? 2 : 1;
  const emptyDouble = doubled && close === 2;
  const name = emptyDouble ? "[" : body.slice(nameStart, close);
  if (name === "") {
    return null;
  }
  const rest = body.slice(body[close + 1] === "]" ? close + 2 : close + 1).trimStart();
  if (rest !== "" && !(rest.startsWith("#") && !/[\n\r\u2028\u2029]/.test(rest))) {
    return null;
  }
  return name.trim();
}

/** First dotted component of a table name, with surrounding quotes removed. */
function firstComponent(header: string): string {
  const quoted = /^"([^"]*)"/.exec(header) ?? /^'([^']*)'/.exec(header);
  if (quoted?.[1] !== undefined) {
    return quoted[1];
  }
  return (header.split(".")[0] ?? "").trim();
}

/**
 * The user's provider_profiles, model_profiles and roles tables (with their sub-tables) and schema_version, copied
 * line by line. The user's own [permissions] and everything else is left out. Throws when a wanted table is absent.
 */
export function extractSettingsSections(userToml: string): string {
  const kept: string[] = [];
  const found = new Set<string>();
  let current: string | null = null;
  let inPreamble = true;
  for (const line of userToml.split(/\r?\n/)) {
    const header = tableHeaderName(line);
    if (header !== null) {
      inPreamble = false;
      current = firstComponent(header);
      if ((WANTED_SECTIONS as readonly string[]).includes(current)) {
        found.add(current);
      }
    }
    const wanted = current !== null && (WANTED_SECTIONS as readonly string[]).includes(current);
    if (wanted || (inPreamble && /^\s*schema_version\s*=/.test(line))) {
      kept.push(line);
    }
  }
  const missing = WANTED_SECTIONS.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new SettingsError(`The user settings file has no [${missing.join("], [")}] table; refusing to run Tirion without them.`);
  }
  return kept.join("\n").trimEnd();
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** A path that can be written as one `Read(...)` rule without any pattern character of its own. */
const SAFE_RULE_PATH = /^[\w ~./:+@-]+$/;

/**
 * `Read(...)` deny rules for the sensitive home locations and for `extraPaths` (absolute files or directories outside
 * the checkout, such as Tirion's own configuration). Backslashes become slashes; a directory (trailing slash) covers
 * everything below it. A path that cannot be written as a plain rule is left out rather than written loosely.
 */
export function readDenyRules(extraPaths: readonly string[] = []): string[] {
  const extra = extraPaths
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path.replace(/\/$/, "") !== "" && SAFE_RULE_PATH.test(path))
    .map((path) => (path.endsWith("/") ? `${path}**` : path));
  return [...SENSITIVE_READS, ...extra].map((path) => `Read(${path})`);
}

/** The permission set that lets Tirion edit exactly `testPath`, and denies shell, production edits and secret reads. */
export function permissionsToml(testPath: string, denyReadPaths: readonly string[] = []): string {
  if (!/^\w[\w./-]*$/.test(testPath) || testPath.split("/").includes("..")) {
    throw new SettingsError(`Test path ${JSON.stringify(testPath)} is not a plain repository-relative path.`);
  }
  const editPermission = `Edit(${testPath})`;
  const deny = [...DENIED_PERMISSIONS, ...readDenyRules(denyReadPaths)];
  return [
    "[permissions]",
    'access = "manual"',
    `allow = [${tomlString(editPermission)}]`,
    `deny = [${deny.map(tomlString).join(", ")}]`,
  ].join("\n");
}

/** The complete per-run settings file. */
export function buildSettingsToml(userToml: string, testPath: string, denyReadPaths: readonly string[] = []): string {
  return `${extractSettingsSections(userToml)}\n\n${permissionsToml(testPath, denyReadPaths)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------

export interface PromptInput {
  readonly cluster: Cluster;
  readonly brief: TestBrief;
  readonly testPath: string;
  readonly testClassName: string;
  readonly previousContent: string | null;
  readonly feedback: readonly string[];
  readonly round: number;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

function clusterSection(cluster: Cluster): string[] {
  return [
    "## The target",
    "",
    `Class: ${cluster.className}`,
    `Method: ${cluster.method}${cluster.descriptor}`,
    "Changes ('mutations') that PIT made to this method which the existing tests did not notice:",
    ...cluster.mutations.map(
      (m) => `- ${m.displayId}: line ${m.line}, ${m.mutator}, ${m.baselineStatus}. ${m.description}`,
    ),
  ];
}

function briefSection(brief: TestBrief): string[] {
  return [
    "## The brief",
    "",
    `Behavior at risk: ${brief.behaviorAtRisk}`,
    "",
    "Documented contract (quotes with where they come from):",
    ...brief.contract.map((q) => `- "${q.quote}" (${q.location}, source ${q.sourceId})`),
    "",
    "What each change would alter, and how it was assessed:",
    ...brief.mutationAssessments.map((a) => `- ${a.key.slice(0, 10)}: ${a.assessment}. ${a.reason}`),
    "",
    "Suggested cases (hints, not answers; check each one against the contract):",
    ...brief.suggestedCases.map((c) => `- input ${c.input} should give ${c.expected}. ${c.rationale}`),
  ];
}

const RULES: readonly string[] = [
  "Write JUnit 5 tests (org.junit.jupiter.api). Start the file with the same Apache License header the other test files of this repository carry; copy it from one of them.",
  "Every test must be deterministic and must assert something. Use plain assertions only.",
  "Do not use sleeps, mocks, reflection, disabled or ignored tests, random values, the clock, the network or the file system.",
  "Write one focused test method per behavior. Give each a name that says what it checks.",
  "Every test method must target at least one change above that the brief assessed as distinguishable: it must fail if that change were made. Do not write a method for a change assessed as likely_equivalent or uncertain, and add no extra cases (no variants, no repeated checks of the same behavior, no coverage for its own sake). A method that kills none of the changes is wasted.",
  "Do not change, rename or remove any test that is already in the file; only add new ones.",
  "Above each test, add a short comment that explains the contract the expected value comes from and names its source (for example the Javadoc of the method, or a specification section). The expected value must come from that source, never from running the code.",
  "Do not add dependencies and do not touch any other file.",
];

function rulesSection(): string[] {
  return ["## Rules for the test", "", ...RULES.map((r) => `- ${r}`)];
}

function fileSection(input: PromptInput): string[] {
  const lines = [
    "## The one file you may write",
    "",
    `Path: ${input.testPath}`,
    `Class: ${input.testClassName}`,
    "You cannot run anything: no Maven, no Java, no shell. Reason about the code by reading it.",
    "Check each input you choose: make sure it does not fail for some other reason than the behavior under test (for example a malformed value rejected by an earlier check), or the test will not reach the changed code.",
  ];
  if (input.previousContent === null) {
    lines.push("The file does not exist yet. Create it.");
  } else {
    lines.push("The file already holds accepted tests. Keep every existing test exactly as it is and add your new tests to the same class.");
  }
  return lines;
}

function feedbackSection(input: PromptInput): string[] {
  if (input.feedback.length === 0) {
    return [];
  }
  const items = input.feedback.slice(-MAX_FEEDBACK_ITEMS).map((f) => `- ${clip(f.trim(), MAX_FEEDBACK_CHARS)}`);
  return [
    "## Why the previous attempt was rejected",
    "",
    "Every earlier round is listed, oldest first. Do not reintroduce a problem that an earlier round already named.",
    "",
    ...items,
    "",
    "Fix exactly these problems.",
  ];
}

/** The task prompt. Plain text; contains no secret and no instruction to run anything. */
export function buildPrompt(input: PromptInput): string {
  const sections = [
    [`# Add a test (round ${input.round} of 3)`, "", "You are adding a unit test to a Java library so that it notices specific behavior changes."],
    clusterSection(input.cluster),
    briefSection(input.brief),
    fileSection(input),
    rulesSection(),
    feedbackSection(input),
    ["When you are done, reply with one short sentence. Do not paste the test into the reply."],
  ];
  return `${sections.filter((s) => s.length > 0).map((s) => s.join("\n")).join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------------------------

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) {
      env[key] = value;
    }
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  return env;
}

function runGit(args: readonly string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      gitExecutable(),
      [...args],
      { cwd, env: gitEnvironment(), timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
        } else {
          reject(new Error(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""} failed: ${redactSecrets(stderr.trim() || error.message)}`));
        }
      },
    );
  });
}

interface Layout {
  readonly checkout: string;
  readonly hooks: string;
  readonly settings: string;
  readonly prompt: string;
  readonly stream: string;
  readonly result: string;
}

function layoutFor(attemptDir: string): Layout {
  return {
    checkout: join(attemptDir, "checkout"),
    hooks: join(attemptDir, "hooks-empty"),
    settings: join(attemptDir, "tirion-settings.toml"),
    prompt: join(attemptDir, "prompt.md"),
    stream: join(attemptDir, "tirion-stream.jsonl"),
    result: join(attemptDir, "tirion-result.json"),
  };
}

/**
 * A git call with hooks pointed at an empty directory and no line-ending conversion, whatever the repository's or
 * the user's own configuration says.
 */
function git(layout: Layout, args: readonly string[], cwd?: string): Promise<string> {
  return runGit(["-c", `core.hooksPath=${layout.hooks}`, "-c", "core.autocrlf=false", ...args], cwd);
}

/**
 * Creates the disposable checkout as a detached git worktree of the target at the base commit (no hooks run, no
 * network transport) and checks HEAD. The worktree lives inside the attempt directory and is removed afterwards.
 */
async function createCheckout(input: WriteTestInput, layout: Layout): Promise<void> {
  mkdirSync(layout.hooks, { recursive: true });
  await git(layout, ["worktree", "add", "--quiet", "--detach", layout.checkout, input.baseCommit], input.targetRepo);
  const head = (await git(layout, ["rev-parse", "HEAD"], layout.checkout)).trim();
  if (head !== input.baseCommit) {
    throw new Error(`The checkout is at ${head}, not the base commit ${input.baseCommit}.`);
  }
}

interface GitAdminSnapshot {
  /** The repository's shared git directory (a worktree shares config and hooks with it). */
  readonly commonDir: string;
  readonly configSha256: string;
  readonly hooks: readonly string[];
}

async function snapshotGitAdmin(layout: Layout): Promise<GitAdminSnapshot> {
  const reported = (await git(layout, ["rev-parse", "--path-format=absolute", "--git-common-dir"], layout.checkout)).trim();
  const commonDir = realpathSync.native(reported);
  const config = readFileSync(join(commonDir, "config"));
  const hooksDir = join(commonDir, "hooks");
  return {
    commonDir,
    configSha256: createHash("sha256").update(config).digest("hex"),
    hooks: existsSync(hooksDir) ? readdirSync(hooksDir).sort() : [],
  };
}

function adminChanged(before: GitAdminSnapshot, after: GitAdminSnapshot): boolean {
  return before.configSha256 !== after.configSha256 || before.hooks.join("\n") !== after.hooks.join("\n");
}

/** Paths from `git status --porcelain=v1 -z`, ignored files included. */
function parseStatusPaths(output: string): string[] {
  return output
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
}

function strictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

type Inspection =
  | { readonly ok: true; readonly content: string; readonly paths: readonly string[] }
  | { readonly ok: false; readonly kind: WriterFailureKind; readonly reason: string };

function refuse(kind: WriterFailureKind, reason: string): Inspection {
  return { ok: false, kind, reason };
}

/** The permitted file as a regular, in-checkout, reasonably small UTF-8 file; refuses everything else. */
function readPermittedFile(checkout: string, testPath: string): Inspection {
  const full = join(checkout, ...testPath.split("/"));
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (stat === undefined) return refuse("no_change", `Tirion did not create ${testPath}.`);
  if (stat.isSymbolicLink() || !stat.isFile()) return refuse("forbidden_change", `${testPath} is not a regular file.`);
  if (stat.size === 0 || stat.size > MAX_TEST_BYTES) return refuse("invalid_output", `${testPath} is empty or larger than ${MAX_TEST_BYTES} bytes.`);
  if (!strictlyInside(realpathSync.native(checkout), realpathSync.native(full))) {
    return refuse("forbidden_change", `${testPath} resolves outside the checkout.`);
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(full));
    return { ok: true, content, paths: [testPath] };
  } catch {
    return refuse("invalid_output", `${testPath} is not valid UTF-8.`);
  }
}

/**
 * Exactly one file may have changed, and it must be `testPath`. Looks at untracked and ignored files (`git status`)
 * and at tracked changes (`git diff`), then at `.git` itself.
 */
async function inspectCheckout(
  layout: Layout,
  testPath: string,
  placed: string | null,
  before: GitAdminSnapshot,
): Promise<Inspection> {
  const status = await git(layout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--no-renames"], layout.checkout);
  const diff = await git(layout, ["diff", "--name-only", "-z", "--no-renames", "HEAD"], layout.checkout);
  const touched = new Set([...parseStatusPaths(status), ...diff.split("\0").filter((p) => p !== "")]);
  const extra = [...touched].filter((p) => p !== testPath).sort(compareCodeUnits);
  if (extra.length > 0) {
    return refuse("forbidden_change", `Tirion changed files other than ${testPath}: ${extra.slice(0, 10).join(", ")}.`);
  }
  if (adminChanged(before, await snapshotGitAdmin(layout))) {
    return refuse("forbidden_change", "Tirion changed the repository's .git configuration or hooks.");
  }
  const read = readPermittedFile(layout.checkout, testPath);
  if (read.ok && placed !== null && read.content === placed) {
    return refuse("no_change", `Tirion left ${testPath} exactly as it was.`);
  }
  return read;
}

/**
 * Removes the worktree: first through git (which also drops its registration in the target repository), then by
 * deleting the directory, then by pruning stale registrations. Only a directory named `checkout` directly inside
 * the attempt directory is ever deleted.
 */
async function removeCheckout(input: WriteTestInput, layout: Layout, warnings: string[]): Promise<void> {
  if (relative(input.attemptDir, layout.checkout) !== "checkout") {
    warnings.push("refused to delete a checkout that is not directly inside the attempt directory");
    return;
  }
  try {
    if (existsSync(layout.checkout)) {
      await git(layout, ["worktree", "remove", "--force", layout.checkout], input.targetRepo).catch(() => undefined);
    }
    rmSync(layout.checkout, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    await git(layout, ["worktree", "prune"], input.targetRepo);
  } catch (error) {
    warnings.push(`could not delete the checkout: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Running Tirion
// ---------------------------------------------------------------------------------------------

/** Command-line arguments of the restricted run. */
export function tirionArgs(promptFile: string, resultFile: string, timeoutSeconds: number, maxModelRequests: number): string[] {
  return [
    "--access",
    "manual",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--no-subagents",
    "--no-memory-auto-save",
    ...ALLOWED_TOOLS.flatMap((tool) => ["--allow-tool", tool]),
    "--format",
    "jsonl",
    "--result-file",
    resultFile,
    "--timeout",
    String(timeoutSeconds),
    "--max-model-requests",
    String(maxModelRequests),
    "--prompt",
    `@${promptFile}`,
  ];
}

/** What the kill timers of one run need: both delays can be shortened by tests. */
export interface KillTimings {
  readonly termGraceMs: number;
  readonly settleMs: number;
}

const DEFAULT_KILL_TIMINGS: KillTimings = { termGraceMs: TERM_GRACE_MS, settleMs: KILL_SETTLE_MS };

/**
 * Runs Tirion: argv array, no shell, standard input closed, output split into lines. The child leads its own process
 * group. When the time is up the group gets SIGTERM, then SIGKILL after 10 seconds; the promise settles even if the
 * child's pipes never close (a grandchild may hold them), a few seconds after the last signal. `onSpawn` is told the
 * pid as soon as the child exists.
 */
export function runTirionProcess(
  spec: TirionRunSpec,
  onSpawn?: (pid: number) => void,
  timings: KillTimings = DEFAULT_KILL_TIMINGS,
): Promise<TirionRunOutcome> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({ exitCode: null, timedOut: false, stderr: "", spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (child.pid !== undefined) onSpawn?.(child.pid);
    let pending = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (outcome: TirionRunOutcome): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      if (pending !== "") spec.onStdoutLine(pending);
      resolve(outcome);
    };
    const stop = (): void => {
      timedOut = true;
      const pid = child.pid;
      if (pid === undefined) {
        child.kill();
        return;
      }
      signalProcessTree(pid, false);
      timers.push(
        setTimeout(() => {
          signalProcessTree(pid, true);
          timers.push(setTimeout(() => finish({ exitCode: null, timedOut, stderr, spawnError: null }), timings.settleMs));
        }, timings.termGraceMs),
      );
    };
    timers.push(setTimeout(stop, spec.timeoutMs));
    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.filter((l) => l.trim() !== "").forEach((l) => spec.onStdoutLine(l));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-64 * 1024);
    });
    child.on("error", (error) => finish({ exitCode: null, timedOut, stderr, spawnError: error.message }));
    child.on("close", (exitCode) => finish({ exitCode, timedOut, stderr, spawnError: null }));
    // The process is gone but a surviving grandchild still holds the pipes: do not wait for them for ever.
    child.on("exit", (exitCode) => {
      if (!settled) {
        timers.push(setTimeout(() => finish({ exitCode, timedOut, stderr, spawnError: null }), timings.settleMs));
      }
    });
  });
}

/** The real runner. */
export const spawnTirion: TirionRunner = (spec) => runTirionProcess(spec);

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return null;
}

function toolArguments(source: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ["arguments", "input", "args", "params"]) {
    const value = source[key];
    if (isRecord(value)) return value;
    if (typeof value === "string") {
      try {
        const parsed: unknown = JSON.parse(value);
        if (isRecord(parsed)) return parsed;
      } catch {
        // Not JSON: no arguments to show.
      }
    }
  }
  return null;
}

function eventFrom(source: Record<string, unknown>): WriterToolEvent | null {
  const tool = firstString(source, ["tool", "tool_name", "name"]);
  if (tool === null || !(ALLOWED_TOOLS as readonly string[]).includes(tool)) {
    return null;
  }
  const args = toolArguments(source) ?? {};
  const path = firstString(args, ["path", "file_path", "filePath"]);
  const code = firstString(args, ["content", "new_string", "new_text", "patch", "diff", "replace"]);
  return {
    tool,
    path: path === null ? null : redactSecrets(path),
    code: code === null ? null : clip(redactSecrets(code), MAX_EVENT_CODE_CHARS),
  };
}

/**
 * Turns one JSONL stream line into a sanitized tool event, or null when it is not a call of an allowed tool.
 * Looks at the line itself and one level of nesting (`item`, `tool_call`, `payload`, `data`, `message`).
 */
export function sanitizeToolEvent(line: string): WriterToolEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const direct = eventFrom(parsed);
  if (direct !== null) {
    return direct;
  }
  for (const key of ["item", "tool_call", "payload", "data", "message"]) {
    const nested = parsed[key];
    const event = isRecord(nested) ? eventFrom(nested) : null;
    if (event !== null) return event;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Result and cost
// ---------------------------------------------------------------------------------------------

interface TirionResultSummary {
  readonly sessionId: string;
  readonly status: string;
  readonly configuredModel: string | null;
  readonly servedModels: readonly string[];
  readonly costMicros: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readResultFile(path: string): TirionResultSummary | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || typeof parsed["session_id"] !== "string" || parsed["session_id"] === "") {
      return null;
    }
    const outcome = isRecord(parsed["outcome"]) ? parsed["outcome"] : {};
    const usage = isRecord(parsed["usage"]) ? parsed["usage"] : {};
    const session = isRecord(usage["session"]) ? usage["session"] : {};
    return {
      sessionId: parsed["session_id"],
      status: typeof outcome["status"] === "string" ? outcome["status"] : "unknown",
      configuredModel: typeof parsed["configured_model"] === "string" ? parsed["configured_model"] : null,
      servedModels: servedModels(session["provider_requests"]),
      costMicros: numberOrNull(session["estimated_usd_micros"]),
      inputTokens: numberOrNull(session["input_tokens"]),
      outputTokens: numberOrNull(session["output_tokens"]),
      cacheReadTokens: numberOrNull(session["cached_input_tokens"]),
      cacheWriteTokens: numberOrNull(session["cache_write_input_tokens"]),
    };
  } catch {
    return null;
  }
}

function costRecord(
  input: WriteTestInput,
  result: TirionResultSummary | null,
  startedAt: Date,
  finishedAt: Date,
  outcome: CallOutcome,
): CostRecord {
  const micros = result?.costMicros ?? null;
  const costUsd = micros === null ? null : micros / 1_000_000;
  const source: CostSource = costUsd === null ? "unknown" : "local_estimate";
  return {
    callId: `writer:${input.cluster.id}:r${input.round}:${startedAt.getTime()}`,
    agent: "writer",
    item: input.itemId,
    provider: "tirion",
    configuredModel: result?.configuredModel ?? "unknown",
    servedModels: result?.servedModels ?? [],
    sessionId: result?.sessionId ?? null,
    inputTokens: result?.inputTokens ?? null,
    outputTokens: result?.outputTokens ?? null,
    cacheReadTokens: result?.cacheReadTokens ?? null,
    cacheWriteTokens: result?.cacheWriteTokens ?? null,
    costUsd,
    costSource: source,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    outcome,
  };
}

// ---------------------------------------------------------------------------------------------
// writeTest
// ---------------------------------------------------------------------------------------------

function validateInput(input: WriteTestInput): string | null {
  if (!COMMIT.test(input.baseCommit)) return "baseCommit must be a full 40-character lowercase hex SHA";
  if (!isAbsolute(input.attemptDir) || !isAbsolute(input.targetRepo)) return "attemptDir and targetRepo must be absolute paths";
  if (!Number.isInteger(input.round) || input.round < 1 || input.round > 3) return "round must be 1, 2 or 3";
  if (input.brief.decision !== "write") return "the brief's decision is not 'write'";
  if (input.brief.clusterId !== input.cluster.id) return "the brief belongs to a different cluster";
  if (input.itemId.trim() === "") return "itemId must not be empty";
  if (!existsSync(input.targetRepo)) return "targetRepo does not exist";
  return null;
}

function failure(kind: WriterFailureKind, reason: string, cost: CostRecord | null = null): WriteTestResult {
  return { ok: false, kind, reason, cost };
}

/** Prepares the checkout and the files Tirion needs; returns the admin snapshot or a failure. */
async function prepare(
  input: WriteTestInput,
  layout: Layout,
  testPath: string,
  testClassName: string,
): Promise<GitAdminSnapshot | WriteTestResult> {
  try {
    await createCheckout(input, layout);
  } catch (error) {
    return failure("checkout_failed", error instanceof Error ? error.message : String(error));
  }
  const full = join(layout.checkout, ...testPath.split("/"));
  if (existsSync(full)) {
    return failure("checkout_failed", `${testPath} already exists at the base commit; the Writer only creates new test files.`);
  }
  try {
    if (input.previousContent !== null) {
      writeFileAtomic(full, input.previousContent);
    }
    const settingsPath = input.userSettingsPath ?? userSettingsPath({ env: input.env ?? process.env });
    // Outside the checkout, Tirion's own configuration and this run's settings file are off limits to its Read tool.
    const denyReads = [`${dirname(settingsPath)}/`, layout.settings];
    writeFileAtomic(layout.settings, buildSettingsToml(readFileSync(settingsPath, "utf8"), testPath, denyReads));
    writeFileAtomic(
      layout.prompt,
      buildPrompt({
        cluster: input.cluster,
        brief: input.brief,
        testPath,
        testClassName,
        previousContent: input.previousContent,
        feedback: input.feedback,
        round: input.round,
      }),
    );
    return await snapshotGitAdmin(layout);
  } catch (error) {
    return failure("settings_failed", redactSecrets(error instanceof Error ? error.message : String(error)));
  }
}

function isFailure(value: GitAdminSnapshot | WriteTestResult): value is WriteTestResult {
  return "ok" in value;
}

function emitSafely(onEvent: WriteTestInput["onEvent"], event: WriterToolEvent | null): void {
  if (event === null || onEvent === undefined) {
    return;
  }
  try {
    onEvent(event);
  } catch {
    // A display problem must never change the run.
  }
}

async function runTirion(input: WriteTestInput, layout: Layout): Promise<{ outcome: TirionRunOutcome; lines: string[] }> {
  const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const maxRequests = input.maxModelRequests ?? DEFAULT_MAX_MODEL_REQUESTS;
  const lines: string[] = [];
  const env = tirionChildEnv({ ...(input.env ?? process.env), TIRION_SETTINGS_PATH: layout.settings });
  const runner = input.runner ?? spawnTirion;
  const command = input.tirionPath ?? tirionExecutable({ env: input.env ?? process.env });
  const outcome = await runner({
    command,
    args: tirionArgs(layout.prompt, layout.result, timeoutSeconds, maxRequests),
    cwd: layout.checkout,
    env,
    timeoutMs: timeoutSeconds * 1000 + KILL_GRACE_MS,
    onStdoutLine: (line) => {
      lines.push(redactSecrets(line));
      emitSafely(input.onEvent, sanitizeToolEvent(line));
    },
  });
  return { outcome, lines };
}

/** Maps a finished run to a failure, or null when the process itself looks fine. */
function processFailure(outcome: TirionRunOutcome, result: TirionResultSummary | null, cost: CostRecord): WriteTestResult | null {
  if (outcome.timedOut) return failure("timeout", "Tirion ran past its time limit and was stopped.", cost);
  if (outcome.exitCode !== 0) {
    return failure("tirion_failed", `Tirion exited with code ${String(outcome.exitCode)}: ${redactSecrets(outcome.stderr.trim().slice(-500))}`, cost);
  }
  if (result === null) return failure("invalid_output", "Tirion reported success but wrote no usable result file.", cost);
  if (result.status !== "completed") return failure("tirion_failed", `Tirion's outcome status is ${result.status}, not completed.`, cost);
  return null;
}

function storeEvidence(layout: Layout, lines: readonly string[], outcome: TirionRunOutcome): void {
  writeFileAtomic(layout.stream, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  if (outcome.stderr.trim() !== "") {
    writeFileAtomic(join(dirname(layout.stream), "tirion-stderr.txt"), redactSecrets(outcome.stderr));
  }
}

/**
 * Runs one restricted Tirion Writer round and returns a verified-contained Candidate (the machine verifier still
 * has to accept it) plus the cost record, or a typed failure that still carries the cost when it is known.
 */
export async function writeTest(input: WriteTestInput): Promise<WriteTestResult> {
  const invalid = validateInput(input);
  if (invalid !== null) {
    return failure("invalid_input", invalid);
  }
  const now = input.now ?? ((): Date => new Date());
  let testPath: string;
  try {
    testPath = testPathFor(input.cluster.className);
  } catch (error) {
    return failure("invalid_input", error instanceof Error ? error.message : String(error));
  }
  const testClassName = testClassNameFor(input.cluster.className);
  const layout = layoutFor(input.attemptDir);
  const warnings: string[] = [];
  mkdirSync(input.attemptDir, { recursive: true });
  try {
    const prepared = await prepare(input, layout, testPath, testClassName);
    if (isFailure(prepared)) {
      return prepared;
    }
    const startedAt = now();
    const { outcome, lines } = await runTirion(input, layout);
    const finishedAt = now();
    storeEvidence(layout, lines, outcome);
    if (outcome.spawnError !== null) {
      return failure("tirion_failed", `Tirion could not be started: ${redactSecrets(outcome.spawnError)}`);
    }
    const result = readResultFile(layout.result);
    const cost = costRecord(input, result, startedAt, finishedAt, outcome.timedOut ? "timeout" : "ok");
    const broken = processFailure(outcome, result, { ...cost, outcome: outcome.timedOut ? "timeout" : "error" });
    if (broken !== null || result === null) {
      return broken ?? failure("invalid_output", "Tirion wrote no usable result file.", cost);
    }
    const inspection = await inspectCheckout(layout, testPath, input.previousContent, prepared);
    if (!inspection.ok) {
      return failure(inspection.kind, inspection.reason, { ...cost, outcome: "invalid_output" });
    }
    const candidate: Candidate = {
      clusterId: input.cluster.id,
      className: input.cluster.className,
      testPath,
      testClassName,
      content: inspection.content,
      contentSha256: createHash("sha256").update(inspection.content, "utf8").digest("hex"),
      baseCommit: input.baseCommit,
      previousContent: input.previousContent,
      round: input.round,
      tirionSessionId: result.sessionId,
    };
    writeFileAtomic(join(input.attemptDir, "candidate-test.java"), inspection.content);
    // `warnings` is filled further by the cleanup in `finally`; the caller reads it after the promise settles.
    return { ok: true, candidate, cost, changedFiles: inspection.paths, warnings };
  } catch (error) {
    return failure("tirion_failed", redactSecrets(error instanceof Error ? error.message : String(error)));
  } finally {
    await removeCheckout(input, layout, warnings);
  }
}
