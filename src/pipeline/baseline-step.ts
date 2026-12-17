/**
 * The baseline PIT report of a campaign: a file in the work root, or a fresh run of the container "baseline" phase as a
 * durable campaign-level step (a work item of its own, kept out of the cluster items).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../fs/atomic.js";
import { resolveInWorkspace } from "../fs/workspace.js";
import type { JsonObject } from "../json.js";
import type { CampaignEnv } from "../workflow/coordinator.js";
import { attemptRelDir, runStep, type ItemContext } from "../workflow/step-runner.js";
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

/** Runs the container baseline phase once; a finished run is reused after a restart. Returns the report text. */
export async function runFreshBaseline(env: CampaignEnv, deps: CrewDeps): Promise<string> {
  const { item } = env.ledger.enqueue(env.fence, BASELINE_ITEM_KEY, { kind: "baseline" });
  const ctx: ItemContext = { ledger: env.ledger, fence: env.fence, log: env.log, item, stateDir: env.stateDir, hold: env.hold };
  const s = deps.settings;
  const result = await runStep(ctx, { name: "baseline", holdAs: "baseline" }, async (step) => {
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
    const file = phase.files.find((f) => f.path === "pit/mutations.xml");
    if (pit === undefined || pit.exitCode !== 0 || file === undefined) {
      throw new BaselineError("The baseline phase finished without a PIT report.");
    }
    // The container has finished and its report is on disk; our ledger does not know yet.
    await step.hold("after-effect");
    writeFileAtomic(join(step.dir, "out", "pit", "mutations.xml"), file.data);
    const output: JsonObject = { file: "out/pit/mutations.xml", sha256: file.sha256, durationMs: phase.durationMs };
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
