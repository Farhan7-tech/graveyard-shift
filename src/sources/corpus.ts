/**
 * Builds the SourceDocs for one target class from the pinned commit (through `git show`) and the locked
 * reference texts. The Javadoc, the other comments, the existing tests and the code each become one doc of
 * their own kind. A reference text is used only after its sha256 matches the lock.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { compareCodeUnits } from "../compare.js";
import type { SourceDoc } from "../contracts.js";
import { redactSecrets } from "../env.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { gitExecutable } from "../tools/executables.js";
import { appliesToClass, sha256Hex, type SourcesConfig, type SourcesLock } from "./config.js";
import { extractJavadoc, extractSourceComments, renderComments, renderJavadoc } from "./java.js";

export { verifyQuote, MIN_QUOTE_CHARS, type QuotePosition } from "./quote.js";

export class SourceIntegrityError extends Error {
  override readonly name = "SourceIntegrityError";
}

/** Reads files of one commit of the target repository. */
export interface GitReader {
  /** File content at the commit, or null when the path does not exist there. */
  show(path: string): Promise<string | null>;
  /** Paths of the entries directly inside `directory` at the commit. */
  list(directory: string): Promise<string[]>;
}

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const CLASS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const GIT_TIMEOUT_MS = 30_000;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  return env;
}

function runGit(repo: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      gitExecutable(),
      ["-C", repo, ...args],
      { env: gitEnv(), timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        if (typeof code === "number") resolve({ code, stdout, stderr });
        else reject(new Error(`git could not run: ${redactSecrets(error.message)}`));
      },
    );
  });
}

/** A reader over a local clone of the target repository, pinned to one commit. */
export function createGitReader(repo: string, commit: string): GitReader {
  if (!COMMIT_PATTERN.test(commit)) throw new SourceIntegrityError("The commit must be a full 40-character lowercase hex SHA.");
  return {
    async show(path) {
      const result = await runGit(repo, ["show", `${commit}:${path}`]);
      return result.code === 0 ? result.stdout : null;
    },
    async list(directory) {
      const result = await runGit(repo, ["ls-tree", "--name-only", commit, `${directory}/`]);
      if (result.code !== 0) return [];
      return result.stdout.split("\n").filter((line) => line.trim() !== "");
    },
  };
}

export interface CorpusSettings {
  /** Fully qualified class name, for example org.apache.commons.validator.routines.ISBNValidator. */
  readonly className: string;
  /** The pinned commit, recorded as the revision of every repository doc. */
  readonly baseCommit: string;
  readonly git: GitReader;
  /** The work root; reference texts are read from `<work root>/sources`. */
  readonly workRoot: string;
  readonly config: SourcesConfig;
  readonly lock: SourcesLock;
  /** Skip references that were never fetched instead of failing. A hash mismatch always fails. */
  readonly allowMissingReferences?: boolean;
}

export interface Corpus {
  readonly docs: readonly SourceDoc[];
  /** Ids of applicable references that were skipped because they are not fetched yet. */
  readonly missingReferences: readonly string[];
}

function makeDoc(
  fields: Pick<SourceDoc, "id" | "kind" | "title" | "location" | "revision" | "text">,
): SourceDoc {
  return { ...fields, sha256: sha256Hex(fields.text) };
}

function simpleName(className: string): string {
  return className.slice(className.lastIndexOf(".") + 1);
}

function packagePath(className: string): string {
  const index = className.lastIndexOf(".");
  return index < 0 ? "" : className.slice(0, index).replaceAll(".", "/");
}

function inPackage(root: string, className: string, file: string): string {
  const pkg = packagePath(className);
  return pkg === "" ? `${root}/${file}` : `${root}/${pkg}/${file}`;
}

function isTestFileOf(path: string, simple: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.startsWith(simple) && /Tests?\.java$/.test(base);
}

async function repositoryDocs(settings: CorpusSettings): Promise<SourceDoc[]> {
  const { className, baseCommit, git } = settings;
  const simple = simpleName(className);
  const sourcePath = inPackage("src/main/java", className, `${simple}.java`);
  const source = await git.show(sourcePath);
  if (source === null) throw new SourceIntegrityError(`${sourcePath} does not exist at commit ${baseCommit}.`);
  const docs: SourceDoc[] = [
    makeDoc({ id: `implementation-${simple}`, kind: "implementation", title: `${simple} source`, location: sourcePath, revision: baseCommit, text: source }),
  ];
  const javadoc = extractJavadoc(source);
  if (javadoc.length > 0) {
    docs.push(
      makeDoc({ id: `javadoc-${simple}`, kind: "javadoc", title: `${simple} Javadoc`, location: sourcePath, revision: baseCommit, text: renderJavadoc(javadoc) }),
    );
  }
  const comments = extractSourceComments(source);
  if (comments.length > 0) {
    docs.push(
      makeDoc({ id: `comments-${simple}`, kind: "source-comment", title: `${simple} source comments`, location: sourcePath, revision: baseCommit, text: renderComments(comments) }),
    );
  }
  docs.push(...(await testDocs(settings, simple)));
  return docs;
}

async function testDocs(settings: CorpusSettings, simple: string): Promise<SourceDoc[]> {
  const directory = inPackage("src/test/java", settings.className, "").replace(/\/$/, "");
  const paths = (await settings.git.list(directory)).filter((p) => isTestFileOf(p, simple));
  const docs: SourceDoc[] = [];
  for (const path of paths.sort(compareCodeUnits)) {
    const text = await settings.git.show(path);
    if (text === null) continue;
    const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.java$/, "");
    docs.push(makeDoc({ id: `test-${base}`, kind: "established-test", title: `${base} (existing test)`, location: path, revision: settings.baseCommit, text }));
  }
  return docs;
}

function readReference(settings: CorpusSettings, spec: SourcesConfig["sources"][number]): SourceDoc | null {
  const entry = settings.lock.sources.find((e) => e.id === spec.id);
  if (entry === undefined) return missing(settings, spec.id, "is not in config/sources.lock.json");
  let text: string;
  try {
    text = readFileSync(resolveInWorkspace(settings.workRoot, `sources/${spec.id}.txt`), "utf8");
  } catch {
    return missing(settings, spec.id, "has no stored text; run scripts/fetch-sources.ts");
  }
  if (sha256Hex(text) !== entry.sha256) {
    throw new SourceIntegrityError(`Reference ${spec.id} does not match its locked sha256; refusing to use it.`);
  }
  return makeDoc({ id: `reference-${spec.id}`, kind: "specification", title: spec.title, location: entry.url, revision: entry.revision, text });
}

function missing(settings: CorpusSettings, id: string, why: string): null {
  if (settings.allowMissingReferences === true) return null;
  throw new SourceIntegrityError(`Reference ${id} ${why}.`);
}

/** All evidence available for the class. */
export async function buildCorpus(settings: CorpusSettings): Promise<Corpus> {
  if (!CLASS_PATTERN.test(settings.className)) throw new SourceIntegrityError(`Invalid class name ${JSON.stringify(settings.className)}.`);
  if (!COMMIT_PATTERN.test(settings.baseCommit)) throw new SourceIntegrityError("The commit must be a full 40-character lowercase hex SHA.");
  const docs = await repositoryDocs(settings);
  const missingReferences: string[] = [];
  for (const spec of settings.config.sources) {
    if (!appliesToClass(spec.appliesTo, settings.className)) continue;
    const doc = readReference(settings, spec);
    if (doc === null) missingReferences.push(spec.id);
    else docs.push(doc);
  }
  return { docs, missingReferences };
}
