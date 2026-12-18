/**
 * Command line of the crew: run, status and report. Every name (state, target, baseline) is a name inside the work
 * root, resolved only through resolveInWorkspace.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CostLedger } from "../cost/ledger.js";
import { redactSecrets } from "../env.js";
import { writeFileAtomic, writeJsonAtomic } from "../fs/atomic.js";
import { resolveInWorkspace, workRoot } from "../fs/workspace.js";
import { LEDGER_FILE, LeaseHeldError } from "../workflow/coordinator.js";
import { COST_FILE, reportOf, runCrew } from "./crew.js";
import { readCrewConfig } from "./crew-config.js";
import { OutcomesStore } from "./outcomes.js";
import { renderMarkdown } from "./report.js";
import { readCampaignStatus } from "./status.js";

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CAMPAIGN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const USAGE = `Usage:
  crew run --campaign <id> --state <name> --target <name> --baseline <name|fresh> --limit-usd <n>
           [--opening-usd <n>] [--class <SimpleName>]... [--cluster <id>] [--limit <n>] [--max-rounds <1-3>]
           [--baseline-tests <n>] [--allow-missing-references] [--hold <step>:<point>[:<cluster id>]]
           [--triage-call-usd <n>] [--audit-call-usd <n>] [--writer-round-usd <n>] [--raise-limit]
           [--target-config <name>]
  crew status --state <name>
  crew report --state <name> [--format json|markdown|both]

--state, --target and --baseline are names inside the work root (GRAVEYARD_WORK_ROOT, or .work). --baseline names a
PIT mutations.xml (or a directory holding mutations.xml or pit/mutations.xml), or "fresh" to run the container baseline phase.
--target-config is a file name inside config/ (default target.json), never a path. Its name and sha256 are pinned to the campaign in
crew-config.json on the first start; a later start with another name or a changed file is refused.
--triage-call-usd (default 0.25) and --audit-call-usd (default 0.75) are the hard cap of one Triager call and of the Auditor's
call; --writer-round-usd (default 0.75) is the cap of one Writer round. The worst case of one item is computed from them. A call
that reaches its cap is an error, and its real cost is recorded.
--limit-usd is pinned to the campaign on its first start; a later start with another limit is refused unless --raise-limit is given
(only upwards; the change is logged). A new item is admitted only while the remaining budget covers the worst case of one item plus
the finishing reserve (GRAVEYARD_FINISH_RESERVE_USD, default 1.00).
"crew status" prints, without starting work: campaign, start, elapsed, items done/total by disposition, the current item and step,
spent/limit/remaining/reserved and the time of the last log event.
--hold exists only for recovery drills: the process stops at that point and waits to be killed. Steps: baseline,
writer, verify, certify; points: before-effect, after-effect.`;

function number(value: string | undefined, name: string, integer = false): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) throw new Error(`${name} must be a non-negative ${integer ? "integer" : "number"}`);
  return n;
}

async function runCommand(values: Record<string, string | string[] | boolean | undefined>, io: CliIo, root: string): Promise<number> {
  const text = (k: string): string | undefined => (typeof values[k] === "string" ? values[k] : undefined);
  const campaign = text("campaign");
  const state = text("state");
  const target = text("target");
  const baseline = text("baseline");
  const limitUsd = number(text("limit-usd"), "--limit-usd");
  if (campaign === undefined || state === undefined || target === undefined || baseline === undefined || limitUsd === undefined) {
    io.err(`run needs --campaign, --state, --target, --baseline and --limit-usd.\n${USAGE}\n`);
    return 2;
  }
  if (!CAMPAIGN_PATTERN.test(campaign)) {
    io.err("--campaign must be 1-64 characters of letters, digits, '_' or '-', starting with a letter or digit.\n");
    return 2;
  }
  mkdirSync(root, { recursive: true });
  const classes = Array.isArray(values["class"]) ? values["class"] : [];
  const maxRounds = number(text("max-rounds"), "--max-rounds", true);
  const limit = number(text("limit"), "--limit", true);
  const openingUsd = number(text("opening-usd"), "--opening-usd");
  const baselineTests = number(text("baseline-tests"), "--baseline-tests", true);
  const triageCallUsd = number(text("triage-call-usd"), "--triage-call-usd");
  const auditCallUsd = number(text("audit-call-usd"), "--audit-call-usd");
  const writerRoundUsd = number(text("writer-round-usd"), "--writer-round-usd");
  const result = await runCrew({
    campaign,
    stateDir: resolveInWorkspace(root, state),
    workRoot: root,
    targetRepo: resolveInWorkspace(root, target),
    baseline,
    classes,
    cluster: text("cluster"),
    limit,
    limitUsd,
    targetConfig: text("target-config"),
    ...(values["raise-limit"] === true ? { raiseLimit: true } : {}),
    ...(openingUsd === undefined ? {} : { openingUsd }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(triageCallUsd === undefined ? {} : { triageCallUsd }),
    ...(auditCallUsd === undefined ? {} : { auditCallUsd }),
    ...(writerRoundUsd === undefined ? {} : { writerRoundUsd }),
    baselineTests,
    allowMissingReferences: values["allow-missing-references"] === true,
    hold: text("hold"),
    out: (line) => io.out(`${line}\n`),
  });
  const failed = result.summary.outcomes.some((o) => o.outcome === "failed" || o.outcome === "parked");
  io.out(`${JSON.stringify(result.summary.outcomes, null, 2)}\n`);
  return failed ? 1 : 0;
}

function readConfig(stateDir: string): { campaign: string; limitUsd: number } {
  const config = readCrewConfig(stateDir);
  if (config === undefined) throw new Error("The state directory holds no crew-config.json; run the crew first.");
  return config;
}

/** Prints where the campaign stands; starts nothing and changes no file. */
function statusCommand(stateDir: string, io: CliIo): number {
  if (!existsSync(join(stateDir, LEDGER_FILE))) {
    io.err("No ledger found in the state directory.\n");
    return 2;
  }
  io.out(`${JSON.stringify(readCampaignStatus(stateDir), null, 2)}\n`);
  return 0;
}

function reportCommand(stateDir: string, format: string, io: CliIo): number {
  if (!existsSync(join(stateDir, LEDGER_FILE))) {
    io.err("No ledger found in the state directory.\n");
    return 2;
  }
  const config = readConfig(stateDir);
  const store = OutcomesStore.open(join(stateDir, LEDGER_FILE), { readOnly: true });
  const costs = CostLedger.open(join(stateDir, COST_FILE), { limitUsd: config.limitUsd });
  try {
    const report = reportOf(store, config.campaign, costs);
    const markdown = renderMarkdown(report);
    writeJsonAtomic(join(stateDir, "report.json"), report);
    writeFileAtomic(join(stateDir, "report.md"), markdown);
    if (format === "json" || format === "both") io.out(`${JSON.stringify(report, null, 2)}\n`);
    if (format === "markdown" || format === "both") io.out(`${markdown}\n`);
    return 0;
  } finally {
    store.close();
    costs.close();
  }
}

/** Runs the CLI and returns the exit code. */
export async function main(argv: readonly string[], io: CliIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command !== "run" && command !== "status" && command !== "report") {
      io.err(`${USAGE}\n`);
      return 2;
    }
    const { values } = parseArgs({
      args: rest,
      options: {
        campaign: { type: "string" },
        state: { type: "string" },
        target: { type: "string" },
        baseline: { type: "string" },
        class: { type: "string", multiple: true },
        cluster: { type: "string" },
        limit: { type: "string" },
        "limit-usd": { type: "string" },
        "target-config": { type: "string" },
        "opening-usd": { type: "string" },
        "max-rounds": { type: "string" },
        "baseline-tests": { type: "string" },
        "triage-call-usd": { type: "string" },
        "audit-call-usd": { type: "string" },
        "writer-round-usd": { type: "string" },
        "allow-missing-references": { type: "boolean" },
        "raise-limit": { type: "boolean" },
        hold: { type: "string" },
        format: { type: "string" },
      },
      strict: true,
    });
    const root = workRoot(env);
    if (command === "run") return await runCommand(values, io, root);
    if (typeof values.state !== "string") {
      io.err(`${command} needs --state.\n${USAGE}\n`);
      return 2;
    }
    const stateDir = resolveInWorkspace(root, values.state);
    if (command === "status") return statusCommand(stateDir, io);
    const format = values.format ?? "both";
    if (format !== "json" && format !== "markdown" && format !== "both") {
      io.err("--format must be json, markdown or both.\n");
      return 2;
    }
    return reportCommand(stateDir, format, io);
  } catch (error) {
    io.err(`${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    return error instanceof LeaseHeldError ? 3 : 2;
  }
}
