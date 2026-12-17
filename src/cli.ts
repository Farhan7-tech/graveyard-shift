import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { redactSecrets } from "./env.js";
import { resolveInWorkspace, workRoot } from "./fs/workspace.js";
import { isRecord } from "./json.js";
import { Ledger } from "./store/ledger.js";
import { LEDGER_FILE, LeaseHeldError, readRunLog, runCampaign, type CampaignItem } from "./workflow/coordinator.js";
import { parseHold } from "./workflow/hold.js";

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CAMPAIGN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const USAGE = `Usage:
  cli run --campaign <id> --items <name.json> --state <name> [--hold <step>:<before-effect|after-effect|running>[:<item key>]]
  cli status --state <name> [--campaign <id>]

--items and --state are names inside the work root, never free paths. The work root is the
environment variable GRAVEYARD_WORK_ROOT, or .work under the current directory. Each segment of a
name must match [A-Za-z0-9][A-Za-z0-9._-]*; segments are separated by "/".

--hold exists only for the recovery drill (scripts/pull-the-plug.ts): at that point the
coordinator logs "drill.hold" and waits forever so it can be killed. It is off by default.`;

/** Reads the items file: a JSON array of { "key": string, "payload": object } with unique keys. */
export function loadItems(path: string): CampaignItem[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new TypeError("The items file must contain a JSON array.");
  }
  const seen = new Set<string>();
  return parsed.map((entry: unknown, index) => {
    if (!isRecord(entry) || typeof entry.key !== "string" || entry.key === "" || !("payload" in entry)) {
      throw new TypeError(`Item ${index} must be an object with a non-empty string "key" and a "payload".`);
    }
    if (seen.has(entry.key)) {
      throw new Error(`Duplicate item key "${entry.key}".`);
    }
    seen.add(entry.key);
    return { key: entry.key, payload: entry.payload as CampaignItem["payload"] };
  });
}

async function runCommand(values: Record<string, string | undefined>, io: CliIo, root: string): Promise<number> {
  const { campaign, items, state, hold } = values;
  if (campaign === undefined || items === undefined || state === undefined) {
    io.err(`run needs --campaign, --items and --state.\n${USAGE}\n`);
    return 2;
  }
  if (!CAMPAIGN_PATTERN.test(campaign)) {
    io.err("--campaign must be 1-64 characters of letters, digits, '_' or '-', starting with a letter or digit.\n");
    return 2;
  }
  const holdSpec = hold === undefined ? undefined : parseHold(hold);
  mkdirSync(root, { recursive: true });
  const summary = await runCampaign({
    campaignId: campaign,
    items: loadItems(resolveInWorkspace(root, items)),
    stateDir: resolveInWorkspace(root, state),
    ...(holdSpec === undefined ? {} : { hold: holdSpec }),
  });
  io.out(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.outcomes.every((entry) => entry.outcome !== "failed" && entry.outcome !== "parked") ? 0 : 1;
}

function statusCommand(values: Record<string, string | undefined>, io: CliIo, root: string): number {
  const { state, campaign } = values;
  if (state === undefined) {
    io.err(`status needs --state.\n${USAGE}\n`);
    return 2;
  }
  const stateDir = resolveInWorkspace(root, state);
  if (!existsSync(join(stateDir, LEDGER_FILE))) {
    io.err(`No ledger found in the state directory.\n`);
    return 2;
  }
  const ledger = Ledger.open(join(stateDir, LEDGER_FILE), { readOnly: true });
  try {
    const log = readRunLog(stateDir);
    const campaigns = ledger.campaignIds().filter((id) => campaign === undefined || id === campaign);
    const report = {
      campaigns: campaigns.map((id) => ({
        id,
        counts: ledger.itemStatusCounts(id),
        lease: ledger.currentLease(id) ?? null,
        items: ledger.listItems(id).map((item) => ({
          key: item.key,
          id: item.id,
          status: item.status,
          attempts: ledger.listAttempts(item.id).map((attempt) => ({
            step: attempt.step,
            attempt: attempt.attempt,
            status: attempt.status,
          })),
        })),
      })),
      effects: ledger.listEffects(),
      log: { records: log.records.length, tornLastLine: log.tornLastLine, corruptLines: log.corruptLines },
    };
    io.out(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}

/** Runs the CLI and returns the process exit code. `env` supplies GRAVEYARD_WORK_ROOT. */
export async function main(
  argv: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command !== "run" && command !== "status") {
      io.err(`${USAGE}\n`);
      return 2;
    }
    const { values } = parseArgs({
      args: rest,
      options: {
        campaign: { type: "string" },
        items: { type: "string" },
        state: { type: "string" },
        hold: { type: "string" },
      },
      strict: true,
    });
    const root = workRoot(env);
    return command === "run" ? await runCommand(values, io, root) : statusCommand(values, io, root);
  } catch (error) {
    io.err(`${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    return error instanceof LeaseHeldError ? 3 : 2;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const code = await main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
  process.exitCode = code;
}
