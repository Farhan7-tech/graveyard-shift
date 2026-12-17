/**
 * Readers of the crew recovery drill: they collect facts from the SQLite ledgers, the cost ledger, the state directory,
 * Git and Docker, read-only. Executables come from the repository's own resolvers, never from PATH.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "../../src/json.js";
import { OutcomesStore } from "../../src/pipeline/outcomes.js";
import { attemptRelDir } from "../../src/workflow/step-runner.js";
import { Ledger } from "../../src/store/ledger.js";
import { gitExecutable } from "../../src/tools/executables.js";
import { dockerExecutable } from "../../src/verify/docker.js";
import type {
  AttemptRow,
  BaselineFacts,
  CertificateFacts,
  CostEntry,
  DispositionRow,
  GitFacts,
  ModelCallRow,
  WorkItemRow,
} from "./crew-measure.js";

export const LEDGER_FILE = "ledger.sqlite";
export const COST_FILE = "cost.sqlite";
/** Containers of the verifier are named gs-verify-<phase>-<suffix>. */
export const CONTAINER_PREFIX = "gs-verify-";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function queryAll(path: string, sql: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  return "";
}

export function readCostEntries(stateDir: string): CostEntry[] {
  return queryAll(join(stateDir, COST_FILE), "SELECT call_id, agent, charged_usd, cost_source FROM cost_entries WHERE entry_type = 'call' ORDER BY seq").map((row) => ({
    callId: str(row["call_id"]),
    agent: str(row["agent"]),
    chargedUsd: Number(row["charged_usd"]),
    costSource: str(row["cost_source"]),
  }));
}

export function readModelCalls(stateDir: string): ModelCallRow[] {
  return queryAll(join(stateDir, LEDGER_FILE), "SELECT request_key, call_id, agent, status FROM gs_model_calls ORDER BY row_id").map((row) => ({
    requestKey: str(row["request_key"]),
    callId: row["call_id"] === null ? null : str(row["call_id"]),
    agent: str(row["agent"]),
    status: str(row["status"]),
  }));
}

export interface LedgerFacts {
  readonly attempts: AttemptRow[];
  readonly workItems: WorkItemRow[];
  readonly dispositions: DispositionRow[];
}

export function readLedgerFacts(stateDir: string, campaign: string): LedgerFacts {
  const path = join(stateDir, LEDGER_FILE);
  const ledger = Ledger.open(path, { readOnly: true });
  const store = OutcomesStore.open(path, { readOnly: true });
  try {
    const items = ledger.listItems(campaign);
    return {
      attempts: items.flatMap((item) => ledger.listAttempts(item.id).map((a) => ({ itemId: item.id, step: a.step, attempt: a.attempt, status: a.status }))),
      workItems: items.map((i) => ({ id: i.id, key: i.key, status: i.status })),
      dispositions: store.items(campaign).map((i) => ({ itemId: i.itemId, disposition: i.disposition, commit: i.commit })),
    };
  } finally {
    store.close();
    ledger.close();
  }
}

function readOptionalFile(path: string): Buffer | null {
  return existsSync(path) ? readFileSync(path) : null;
}

/** The hash recorded by a completed step attempt in its result.json, or null. */
function recordedHash(resultPath: string): string | null {
  const bytes = readOptionalFile(resultPath);
  if (bytes === null) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    const output = isRecord(parsed) ? parsed["output"] : undefined;
    const value = isRecord(output) ? output["sha256"] : undefined;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * The baseline attempts of the campaign and the hashes of the PIT report in the newest attempt directory, and of the
 * newest completed attempt's own recorded hash.
 */
export function readBaselineReport(stateDir: string, campaign: string): { attempts: number; fileHash: string | null; recorded: string | null; completedFileHash: string | null } {
  const ledger = Ledger.open(join(stateDir, LEDGER_FILE), { readOnly: true });
  try {
    const item = ledger.listItems(campaign).find((i) => i.key === "baseline");
    if (item === undefined) return { attempts: 0, fileHash: null, recorded: null, completedFileHash: null };
    const attempts = ledger.listAttempts(item.id, "baseline");
    const reportOf = (attempt: number): Buffer | null => readOptionalFile(join(stateDir, attemptRelDir(item.id, "baseline", attempt), "out", "pit", "mutations.xml"));
    const newest = attempts.at(-1);
    const completed = ledger.latestCompletedAttempt(item.id, "baseline");
    const newestFile = newest === undefined ? null : reportOf(newest.attempt);
    const completedFile = completed === undefined ? null : reportOf(completed.attempt);
    return {
      attempts: attempts.length,
      fileHash: newestFile === null ? null : sha256(newestFile),
      recorded: completed === undefined ? null : recordedHash(join(stateDir, attemptRelDir(item.id, "baseline", completed.attempt), "result.json")),
      completedFileHash: completedFile === null ? null : sha256(completedFile),
    };
  } finally {
    ledger.close();
  }
}

export function baselineFacts(atKillHash: string | null, final: ReturnType<typeof readBaselineReport>): BaselineFacts {
  return { hashAtKill: atKillHash, hashFinal: final.completedFileHash, recordedFinal: final.recorded, attempts: final.attempts };
}

export function readCertificates(stateDir: string): CertificateFacts {
  const root = join(stateDir, "certificates");
  if (!existsSync(root)) return { dirs: [], ids: [] };
  const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const ids: string[] = [];
  for (const dir of dirs) {
    const bytes = readOptionalFile(join(root, dir, "certificate.json"));
    if (bytes === null) continue;
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (isRecord(parsed) && typeof parsed["certificate_id"] === "string") ids.push(parsed["certificate_id"]);
  }
  return { dirs, ids };
}

// ---------------------------------------------------------------------------------------------
// Git and Docker
// ---------------------------------------------------------------------------------------------

export function git(repo: string, args: readonly string[]): string {
  return execFileSync(gitExecutable(), ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

export function headOf(repo: string): string {
  return git(repo, ["rev-parse", "HEAD"]);
}

/** The refs the crew made for a campaign, the commits each is ahead of the base, and the state of the working tree. */
export function readGitFacts(repo: string, campaign: string, baseCommit: string, headBefore: string): GitFacts {
  const listing = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", `refs/heads/graveyard/${campaign}/`]);
  const refs = listing === "" ? [] : listing.split("\n").map((line) => {
    const [name = "", commit = ""] = line.trim().split(" ");
    return { name, commit };
  });
  const commitsAhead: Record<string, number> = {};
  for (const ref of refs) commitsAhead[ref.name] = Number(git(repo, ["rev-list", "--count", `${baseCommit}..${ref.name}`]));
  const status = git(repo, ["status", "--porcelain=v1", "--untracked-files=all"]);
  return { refs, commitsAhead, treeClean: status === "", treeStatus: status, headBefore, headAfter: headOf(repo) };
}

/** Running containers whose name starts with our prefix. */
export function runningContainers(): string[] {
  const out = execFileSync(dockerExecutable(), ["ps", "--filter", `name=${CONTAINER_PREFIX}`, "--format", "{{.Names}}"], { encoding: "utf8", windowsHide: true });
  return out.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

export function dockerVersion(): string {
  return execFileSync(dockerExecutable(), ["--version"], { encoding: "utf8", windowsHide: true }).trim();
}

export function gitVersion(): string {
  return execFileSync(gitExecutable(), ["--version"], { encoding: "utf8", windowsHide: true }).trim();
}
