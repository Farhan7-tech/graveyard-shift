/**
 * Reads every genuine source of a state directory once: the outcomes ledger, the cost ledger, run.jsonl,
 * crew-config.json, the certificates, the audits and the optional Gatekeeper summary. Nothing is estimated.
 * The sources are only read: the ledgers are opened for reading (the cost ledger through its own class).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAuditVerdict, type AuditVerdict } from "../contracts.js";
import { CostLedger } from "../cost/ledger.js";
import { isRecord } from "../json.js";
import { parseMutationsXml } from "../pit/parse.js";
import { COST_FILE, CREW_CONFIG_FILE, reportOf } from "../pipeline/crew.js";
import { BASELINE_ITEM_KEY } from "../pipeline/baseline-step.js";
import { OutcomesStore, type ItemRecord, type MutationRecord } from "../pipeline/outcomes.js";
import type { Report } from "../pipeline/report.js";
import { Ledger, type ItemStatus } from "../store/ledger.js";
import { workItemId } from "../store/ids.js";
import { LEDGER_FILE, LOG_FILE } from "../workflow/coordinator.js";
import { chooseFeatured, featuredCase, GazetteError, readStateCertificates, type CertificateIndex, type FeaturedCase, type StateCertificates } from "./certificates.js";
import { buildCertificateIndex } from "./current.js";
import { readGatekeeper, type GatekeeperResult } from "./gatekeeper.js";
import { readRunLogFacts, type RunLogFacts } from "./run-log.js";

export interface GazetteOptions {
  /** Absolute path of the state directory. */
  readonly stateDir: string;
  /** The state's name inside the work root; used to print the replay command of a certificate. */
  readonly stateName: string;
  readonly completion?: { readonly crew: number; readonly gate: number };
  /** Text of a baseline mutations.xml, when the campaign used a baseline file instead of a fresh baseline phase. */
  readonly baselineXml?: string;
  /** Certificate id, id prefix or item id of the featured case. */
  readonly feature?: string;
  /** A derived (corrected) Gatekeeper summary, by name inside the state directory, used instead of gatekeeper/summary.json. */
  readonly gatekeeperSummary?: string;
  readonly now?: () => Date;
}

export interface CrewConfigFacts {
  readonly campaign: string;
  readonly limitUsd: number;
  readonly openingUsd: number | null;
  readonly maxRounds: number | null;
  readonly triagerModel: string | null;
  readonly auditorModel: string | null;
}

export interface BaselineFacts {
  /** Where the counts come from; "unavailable" when no baseline report could be read. */
  readonly source: "fresh baseline report" | "baseline file" | "unavailable";
  readonly survived: number | null;
  readonly uncovered: number | null;
  readonly note: string | null;
}

export interface LedgerItem {
  readonly id: string;
  readonly key: string;
  readonly status: ItemStatus;
}

export interface GazetteData {
  readonly stateName: string;
  readonly completion?: { readonly crew: number; readonly gate: number };
  readonly generatedAt: string;
  readonly config: CrewConfigFacts;
  readonly report: Report;
  readonly items: readonly ItemRecord[];
  readonly mutations: readonly MutationRecord[];
  /** The campaign's queued work items (the baseline step excluded) as the ledger holds them. */
  readonly ledgerItems: readonly LedgerItem[];
  readonly acceptedItemIds: readonly string[];
  /** Accepted changes: one per accepted item. Several can extend the same test file. */
  readonly acceptedChanges: number;
  /** Distinct test file paths the accepted changes went into. */
  readonly acceptedTestFiles: number;
  readonly baseline: BaselineFacts;
  readonly runLog: RunLogFacts;
  readonly audits: ReadonlyMap<string, AuditVerdict>;
  readonly certificates: StateCertificates;
  /** Each certificate resolved by full id through the supersession chain. */
  readonly certificateIndex: CertificateIndex;
  readonly featured: FeaturedCase | null;
  readonly gatekeeper: GatekeeperResult;
  /** Sources that were not there, in words, for the notes. */
  readonly missing: readonly string[];
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readConfigFacts(stateDir: string): CrewConfigFacts {
  const path = join(stateDir, CREW_CONFIG_FILE);
  if (!existsSync(path)) throw new GazetteError(`The state directory holds no ${CREW_CONFIG_FILE}; run the crew first.`);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed) || typeof parsed["campaign"] !== "string" || typeof parsed["limitUsd"] !== "number") {
    throw new GazetteError(`${CREW_CONFIG_FILE} is malformed.`);
  }
  return {
    campaign: parsed["campaign"],
    limitUsd: parsed["limitUsd"],
    openingUsd: nonNegative(parsed["openingUsd"]),
    maxRounds: nonNegative(parsed["maxRounds"]),
    triagerModel: str(parsed["triagerModel"]),
    auditorModel: str(parsed["auditorModel"]),
  };
}

function countStatuses(xml: string): { survived: number; uncovered: number } {
  const mutations = parseMutationsXml(xml).mutations;
  return { survived: mutations.filter((m) => m.status === "SURVIVED").length, uncovered: mutations.filter((m) => m.status === "NO_COVERAGE").length };
}

/** The newest fresh-baseline report stored in the state (artifacts/<baseline item>/baseline-<n>/out/pit/mutations.xml). */
function freshBaselinePath(stateDir: string, campaign: string): string | null {
  const dir = join(stateDir, "artifacts", workItemId(campaign, BASELINE_ITEM_KEY));
  if (!existsSync(dir)) return null;
  const attempts = readdirSync(dir)
    .map((name) => /^baseline-(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  for (const match of attempts) {
    const path = join(dir, match[0], "out", "pit", "mutations.xml");
    if (existsSync(path)) return path;
  }
  return null;
}

export function readBaselineFacts(stateDir: string, campaign: string, baselineXml: string | undefined): BaselineFacts {
  const unavailable = (note: string): BaselineFacts => ({ source: "unavailable", survived: null, uncovered: null, note });
  try {
    if (baselineXml !== undefined) return { source: "baseline file", ...countStatuses(baselineXml), note: null };
    const path = freshBaselinePath(stateDir, campaign);
    if (path === null) return unavailable("the campaign used a baseline file; pass --baseline <name> to count its survivors and uncovered mutations");
    return { source: "fresh baseline report", ...countStatuses(readFileSync(path, "utf8")), note: null };
  } catch (error) {
    return unavailable(`the baseline report cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readAudit(stateDir: string, itemId: string): AuditVerdict | undefined {
  const path = join(stateDir, "artifacts", itemId, "audit.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = parseAuditVerdict(JSON.parse(readFileSync(path, "utf8")));
    return parsed.ok ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

function readAudits(stateDir: string, items: readonly ItemRecord[]): Map<string, AuditVerdict> {
  const audits = new Map<string, AuditVerdict>();
  for (const item of items) {
    const audit = readAudit(stateDir, item.itemId);
    if (audit !== undefined) audits.set(item.itemId, audit);
  }
  return audits;
}

interface Stores {
  readonly report: Report;
  readonly items: ItemRecord[];
  readonly mutations: MutationRecord[];
  readonly ledgerItems: LedgerItem[];
  readonly acceptedItemIds: string[];
  readonly acceptedTestPaths: string[];
  readonly costLedgerPresent: boolean;
}

function readStores(stateDir: string, config: CrewConfigFacts): Stores {
  const ledgerPath = join(stateDir, LEDGER_FILE);
  if (!existsSync(ledgerPath)) throw new GazetteError(`No ${LEDGER_FILE} in the state directory.`);
  const costPath = join(stateDir, COST_FILE);
  const costLedgerPresent = existsSync(costPath);
  const store = OutcomesStore.open(ledgerPath, { readOnly: true });
  const ledger = Ledger.open(ledgerPath, { readOnly: true });
  const costs = costLedgerPresent ? CostLedger.open(costPath, { limitUsd: config.limitUsd }) : null;
  try {
    const campaign = config.campaign;
    const accepted = store.acceptedTests(campaign);
    return {
      report: reportOf(store, campaign, costs),
      items: store.items(campaign),
      mutations: store.mutations(campaign),
      ledgerItems: ledger
        .listItems(campaign)
        .filter((i) => i.key !== BASELINE_ITEM_KEY)
        .map((i) => ({ id: i.id, key: i.key, status: i.status })),
      acceptedItemIds: accepted.map((t) => t.itemId),
      acceptedTestPaths: accepted.map((t) => t.testPath),
      costLedgerPresent,
    };
  } finally {
    costs?.close();
    ledger.close();
    store.close();
  }
}

function missingSources(stateDir: string, stores: Stores, runLog: RunLogFacts, gatekeeper: GatekeeperResult): string[] {
  const missing: string[] = [];
  if (!stores.costLedgerPresent) missing.push(`${COST_FILE} (no cost ledger: spend and budget are unknown)`);
  if (!runLog.present) missing.push(`${LOG_FILE} (no run log: elapsed time, restarts and the timeline are unknown)`);
  if (gatekeeper.state === "absent") missing.push("gatekeeper/summary.json (the Gatekeeper has not run)");
  if (!existsSync(join(stateDir, "certificates"))) missing.push("certificates/ (no certificate was written)");
  return missing;
}

/** Collects everything the Gazette shows. Throws GazetteError when the state is not a crew state. */
export function collectGazetteData(options: GazetteOptions): GazetteData {
  const config = readConfigFacts(options.stateDir);
  const stores = readStores(options.stateDir, config);
  const runLog = readRunLogFacts(join(options.stateDir, LOG_FILE));
  const gatekeeper = readGatekeeper(options.stateDir, options.gatekeeperSummary);
  if (gatekeeper.state === "present" && gatekeeper.summary.campaign !== null && gatekeeper.summary.campaign !== config.campaign) {
    throw new GazetteError("Gatekeeper summary belongs to a different campaign.");
  }
  const certificates = readStateCertificates(options.stateDir);
  const certificateIndex = buildCertificateIndex(certificates.certificates, gatekeeper);
  const chosen = chooseFeatured(certificates.certificates, certificateIndex, stores.acceptedItemIds, options.feature);
  return {
    stateName: options.stateName,
    ...(options.completion ? { completion: options.completion } : {}),
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    config,
    report: stores.report,
    items: stores.items,
    mutations: stores.mutations,
    ledgerItems: stores.ledgerItems,
    acceptedItemIds: stores.acceptedItemIds,
    acceptedChanges: stores.acceptedItemIds.length,
    acceptedTestFiles: new Set(stores.acceptedTestPaths).size,
    baseline: readBaselineFacts(options.stateDir, config.campaign, options.baselineXml),
    runLog,
    audits: readAudits(options.stateDir, stores.items),
    certificates,
    certificateIndex,
    featured: chosen === null ? null : featuredCase(chosen, options.stateDir),
    gatekeeper,
    missing: missingSources(options.stateDir, stores, runLog, gatekeeper),
  };
}
