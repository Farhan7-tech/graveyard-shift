/**
 * The baseline PIT report of a campaign: a file in the work root, or a fresh run of the container "baseline" phase as a
 * durable campaign-level step (a work item of its own, kept out of the cluster items).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic, writeJsonAtomic } from "../fs/atomic.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import { isRecord, type JsonObject } from "../json.js";
import type { CampaignEnv } from "../workflow/coordinator.js";
import { attemptRelDir, runStep, type ItemContext, type RecoveryInfo } from "../workflow/step-runner.js";
import { DEFAULT_TIMEOUTS } from "../verify/verifier.js";
import type { CrewDeps } from "./context.js";

export const FRESH_BASELINE = "fresh";
export const BASELINE_ITEM_KEY = "baseline";

export class BaselineError extends Error {
  override readonly name = "BaselineError";
}

/** Text of a baseline report named in the work root: an XML file, or a directory holding mutations.xml or pit/mutations.xml. */
export function readBaselineFile(workRoot: string, name: string): string {
  const path = resolveInWorkspace(workRoot, name);
  if (!existsSync(path)) throw new BaselineError(`The baseline ${name} does not exist in the work root.`);
  let file = path;
  if (statSync(path).isDirectory()) {
    const direct = join(path, "mutations.xml");
    file = existsSync(direct) ? direct : join(path, "pit", "mutations.xml");
  }
  if (!existsSync(file)) throw new BaselineError(`The baseline ${name} holds no mutations.xml.`);
  return readFileSync(file, "utf8");
}

/** Written once every file of the finished container phase is on disk; a dead run's attempt holding it can be adopted. */
export const BASELINE_MANIFEST = "phase-complete.json";
const REPORT_PATH = "pit/mutations.xml";

interface ManifestFile {
  readonly path: string;
  readonly sha256: string;
}

function manifestFiles(value: unknown): ManifestFile[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files: ManifestFile[] = [];
  for (const entry of value as unknown[]) {
    if (!isRecord(entry) || typeof entry["path"] !== "string" || typeof entry["sha256"] !== "string") return undefined;
    files.push({ path: entry["path"], sha256: entry["sha256"] });
  }
  return files;
}

function fileIntact(dir: string, file: ManifestFile): boolean {
  const path = join(dir, "out", ...file.path.split("/"));
  return existsSync(path) && createHash("sha256").update(readFileSync(path)).digest("hex") === file.sha256;
}

/**
 * Output of a baseline attempt a dead run left open, when the container had finished and all its files were stored
 * and still match their recorded hashes. The paid-for container run is then adopted instead of repeated.
 */
async function recoverBaseline(info: RecoveryInfo): Promise<JsonObject | undefined> {
  const newest = info.unfinished[info.unfinished.length - 1];
  return newest === undefined ? undefined : adoptableOutput(info.dirOf(newest.attempt));
}

function adoptableOutput(dir: string): JsonObject | undefined {
  const path = join(dir, BASELINE_MANIFEST);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const files = isRecord(parsed) ? manifestFiles(parsed["files"]) : undefined;
    const report = files?.find((f) => f.path === REPORT_PATH);
    const durationMs = isRecord(parsed) ? parsed["durationMs"] : undefined;
    if (files === undefined || report === undefined || typeof durationMs !== "number") return undefined;
    return files.every((f) => fileIntact(dir, f)) ? { file: `out/${REPORT_PATH}`, sha256: report.sha256, durationMs } : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the container baseline phase once; a finished run is reused or adopted after a restart. Returns the report text. */
export async function runFreshBaseline(env: CampaignEnv, deps: CrewDeps): Promise<string> {
  const { item } = env.ledger.enqueue(env.fence, BASELINE_ITEM_KEY, { kind: "baseline" });
  const ctx: ItemContext = { ledger: env.ledger, fence: env.fence, log: env.log, item, stateDir: env.stateDir, hold: env.hold };
  const s = deps.settings;
  const result = await runStep(ctx, { name: "baseline", holdAs: "baseline", recover: recoverBaseline }, async (step) => {
    const tar = await deps.git.archive(s.target.baseCommit);
    const phase = await deps.runPhase({
      phase: "baseline",
      args: [],
      sourceTar: tar,
      imageId: s.verifier.imageId,
      timeoutMs: DEFAULT_TIMEOUTS.pitMs,
      outDir: join(step.dir, "out"),
    });
    if (phase.kind === "infrastructure") throw new BaselineError(`The baseline phase failed (${phase.reason}): ${phase.message}`);
    const pit = phase.steps.find((p) => p.name === "pit");
    const file = phase.files.find((f) => f.path === REPORT_PATH);
    if (pit === undefined || pit.exitCode !== 0 || file === undefined) {
      throw new BaselineError("The baseline phase finished without a PIT report.");
    }
    for (const f of phase.files) writeFileAtomic(join(step.dir, "out", ...f.path.split("/")), f.data);
    writeJsonAtomic(join(step.dir, BASELINE_MANIFEST), {
      durationMs: phase.durationMs,
      files: phase.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
    });
    // The container has finished and its files are stored; our ledger does not know yet. A kill here is adopted.
    await step.hold("after-effect");
    const output: JsonObject = { file: `out/${REPORT_PATH}`, sha256: file.sha256, durationMs: phase.durationMs };
    return output;
  });
  const dir = join(env.stateDir, attemptRelDir(item.id, "baseline", result.attempt));
  const bytes = readFileSync(join(dir, "out", "pit", "mutations.xml"));
  if (createHash("sha256").update(bytes).digest("hex") !== result.output["sha256"]) {
    throw new BaselineError("The stored baseline report does not match its recorded hash.");
  }
  env.ledger.setItemStatus(env.fence, item.id, "completed");
  return bytes.toString("utf8");
}
