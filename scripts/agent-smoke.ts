/**
 * Runs the Triager or the Auditor live (through the Claude CLI, or the API when explicitly configured) on one
 * JSON file inside the work root, and prints the result and the cost.
 *
 *   tsx scripts/agent-smoke.ts triager --input cluster.json [--target target] [--item smoke-1]
 *   tsx scripts/agent-smoke.ts auditor --input candidate.json [--target target] [--item smoke-1]
 *
 * triager input:  { "cluster": <Cluster>, "methodSource": "<java text, optional>" }
 * auditor input:  { "className": "...", "candidateContent": "...", "assertions": [{assertionId, line, code}],
 *                   "writerModel": "...", "writerServedModels": ["..."] }
 *
 * Every name is resolved inside the work root (GRAVEYARD_WORK_ROOT, default .work). The target repository is a
 * local clone there. Money limits: --limit-usd (default 5, whole ledger) and --max-call-usd (default 1).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AUDITOR_FINAL_SCHEMA, auditorModel, runAuditor, type AuditorInput, type ExtractedAssertion } from "../src/agents/auditor.js";
import { createAgentProvider, providerSupportsTools, selectProviderKind } from "../src/agents/provider-factory.js";
import { TRIAGER_FINAL_SCHEMA, runTriager, triagerModel } from "../src/agents/triager.js";
import { parseCluster, type CostRecord, type SourceDoc } from "../src/contracts.js";
import { CostLedger } from "../src/cost/ledger.js";
import { resolveInWorkspace, workRoot } from "../src/fs/workspace.js";
import { isRecord } from "../src/json.js";
import { parseTargetConfig } from "../src/pit/target.js";
import { parseSourcesConfig, parseSourcesLock } from "../src/sources/config.js";
import { buildCorpus, createGitReader } from "../src/sources/corpus.js";

const repositoryRoot = resolve(import.meta.dirname, "..");

interface Smoke {
  readonly root: string;
  readonly target: string;
  readonly item: string;
  readonly model: string;
  readonly costs: CostRecord[];
  readonly provider: ReturnType<typeof createAgentProvider>;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function money(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} must be a JSON object`);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`${what} must be a non-empty string`);
  return value;
}

function textList(value: unknown, what: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${what} must be an array`);
  return value.map((v, i) => text(v, `${what}[${i}]`));
}

function assertionsOf(value: unknown): ExtractedAssertion[] {
  if (!Array.isArray(value)) throw new Error("assertions must be an array");
  return value.map((entry: unknown, i) => {
    const a = objectOf(entry, `assertions[${i}]`);
    const line = a["line"];
    if (typeof line !== "number") throw new Error(`assertions[${i}].line must be a number`);
    return { assertionId: text(a["assertionId"], `assertions[${i}].assertionId`), line, code: text(a["code"], `assertions[${i}].code`) };
  });
}

async function corpusFor(smoke: Smoke, className: string): Promise<{ docs: readonly SourceDoc[]; missing: readonly string[] }> {
  const target = parseTargetConfig(readJson(join(repositoryRoot, "config", "target.json")));
  const config = parseSourcesConfig(readJson(join(repositoryRoot, "config", "sources.json")));
  const lock = parseSourcesLock(readJson(join(repositoryRoot, "config", "sources.lock.json")));
  const corpus = await buildCorpus({
    className,
    baseCommit: target.baseCommit,
    git: createGitReader(resolveInWorkspace(smoke.root, smoke.target), target.baseCommit),
    workRoot: smoke.root,
    config,
    lock,
    allowMissingReferences: true,
  });
  return { docs: corpus.docs, missing: corpus.missingReferences };
}

function ofKind(docs: readonly SourceDoc[], kind: SourceDoc["kind"]): SourceDoc[] {
  return docs.filter((d) => d.kind === kind);
}

async function smokeTriager(smoke: Smoke, file: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCluster(file["cluster"]);
  if (!parsed.ok) throw new Error(`The cluster is invalid: ${parsed.error}`);
  const cluster = parsed.value;
  const { docs, missing } = await corpusFor(smoke, cluster.className);
  const implementation = ofKind(docs, "implementation")[0];
  const methodSource = typeof file["methodSource"] === "string" ? file["methodSource"] : (implementation?.text ?? "");
  const withTools = providerSupportsTools(selectProviderKind());
  const result = await runTriager({ cluster, methodSource, docs, item: smoke.item, provider: smoke.provider, model: smoke.model, withTools });
  return { missingReferences: missing, ...result };
}

async function smokeAuditor(smoke: Smoke, file: Record<string, unknown>): Promise<unknown> {
  const { docs, missing } = await corpusFor(smoke, text(file["className"], "className"));
  const classSource = ofKind(docs, "implementation")[0];
  if (classSource === undefined) throw new Error("The class source was not found");
  const input: AuditorInput = {
    candidateContent: text(file["candidateContent"], "candidateContent"),
    assertions: assertionsOf(file["assertions"]),
    classSource,
    javadoc: ofKind(docs, "javadoc")[0] ?? null,
    sourceComments: ofKind(docs, "source-comment")[0] ?? null,
    references: ofKind(docs, "specification"),
    existingTests: ofKind(docs, "established-test"),
  };
  const result = await runAuditor({
    input,
    provider: smoke.provider,
    model: smoke.model,
    writerModel: text(file["writerModel"], "writerModel"),
    writerServedModels: textList(file["writerServedModels"] ?? [], "writerServedModels"),
    item: smoke.item,
  });
  return { missingReferences: missing, ...result };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      input: { type: "string" },
      target: { type: "string", default: "target" },
      item: { type: "string", default: "smoke-1" },
      "limit-usd": { type: "string" },
      "max-call-usd": { type: "string" },
    },
  });
  const which = positionals[0];
  if ((which !== "triager" && which !== "auditor") || values.input === undefined) {
    console.error("usage: agent-smoke <triager|auditor> --input <json name in the work root> [--target <name>] [--item <id>]");
    return 2;
  }
  const root = workRoot();
  const file = objectOf(readJson(resolveInWorkspace(root, values.input)), "The input file");
  const ledger = CostLedger.open(resolveInWorkspace(root, "smoke-cost.sqlite"), { limitUsd: money(values["limit-usd"], 5, "--limit-usd") });
  const costs: CostRecord[] = [];
  const model = which === "triager" ? triagerModel() : auditorModel();
  try {
    const provider = createAgentProvider({
      model,
      finalSchemas: { triager: TRIAGER_FINAL_SCHEMA, auditor: AUDITOR_FINAL_SCHEMA },
      maxBudgetUsd: money(values["max-call-usd"], 1, "--max-call-usd"),
      item: values.item,
      reserve: (id, usd) => ledger.reserve(id, usd),
      onCost: (record) => {
        costs.push(record);
        ledger.settle(record);
      },
    });
    const smoke: Smoke = { root, target: values.target, item: values.item, model, costs, provider };
    const result = which === "triager" ? await smokeTriager(smoke, file) : await smokeAuditor(smoke, file);
    console.log(JSON.stringify({ agent: which, model, result, costs, ledger: ledger.summary() }, null, 2));
    return 0;
  } finally {
    ledger.close();
  }
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
