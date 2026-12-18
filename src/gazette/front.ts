/** Front-page sections: the review decision, the summary counts and the gate. */
import type { GazetteData } from "./collect.js";
import { code, joinCells, link, maybeLink, paragraph, strong, table, type Block, type Cell, type Section, type Span } from "./doc.js";
import { duration, plural, stamp, usd } from "./format.js";
import { classPasses, type GatekeeperClass, type GatekeeperEdition } from "./gatekeeper.js";
import type { Lookup } from "./lookup.js";

export interface BuildContext {
  readonly data: GazetteData;
  readonly lookup: Lookup;
  /** Prefix that turns a state-relative path into a link from the output directory ("" when they are the same). */
  readonly hrefBase: string;
}

// ---------------------------------------------------------------------------------------------
// Facts of the front page
// ---------------------------------------------------------------------------------------------

function elapsedText(data: GazetteData): string {
  const log = data.runLog;
  if (!log.present || log.wallSeconds === null) return "unknown: the state holds no usable run.jsonl";
  const end = log.finished ? "campaign finished" : "last log record; the log does not record a finish";
  return `${duration(log.wallSeconds)} (${stamp(log.startedAt)} to ${stamp(log.endedAt)}; ${end})`;
}

function runningText(data: GazetteData): string {
  const log = data.runLog;
  if (!log.present || log.activeSeconds === null) return "unknown";
  const wall = log.wallSeconds ?? log.activeSeconds;
  const down = Math.max(0, wall - log.activeSeconds);
  return `${duration(log.activeSeconds)} with a coordinator running; ${duration(down)} between runs`;
}

function spendText(data: GazetteData): string {
  const b = data.report.budget;
  if (b === null) return "unknown: the state holds no cost ledger";
  return `${usd(b.spentUsd, 2)} spent of a ${usd(b.limitUsd, 2)} limit; ${usd(b.remainingUsd, 2)} remaining`;
}

/** The gate in one line. */
export function gateText(data: GazetteData): string {
  const gk = data.gatekeeper;
  if (gk.state === "absent") return "not run (no gatekeeper summary in the state)";
  if (gk.state === "invalid") return `unknown: the gatekeeper summary cannot be read (${gk.error})`;
  const classes = gk.summary.classes;
  if (classes.length === 0) return "the Gatekeeper ran and recorded no classes";
  const passing = classes.filter(classPasses).length;
  const blockers = classes.filter((c) => c.blocker !== null).length;
  return `${passing} of ${plural(classes.length, "class", "classes")} pass the SonarQube gate; ${plural(blockers, "blocker")}`;
}

// ---------------------------------------------------------------------------------------------
// Review decision
// ---------------------------------------------------------------------------------------------

function optionalLink(text: string, href: string | null | undefined): Span[] {
  return href === null || href === undefined ? [] : [" ", link(text, href)];
}

function gateActions(classes: readonly GatekeeperClass[]): Cell[] {
  const actions: Cell[] = [];
  for (const c of classes) {
    const status = c.sonar?.status ?? null;
    if (c.blocker !== null) {
      actions.push([strong("Blocker"), ` for ${c.className}: ${c.blocker}`, ...optionalLink("PR", c.pr?.url)]);
    } else if (status !== null && status !== "OK") {
      actions.push([strong("Gate not passing"), ` for ${c.className}: SonarQube status ${status}`, ...optionalLink("analysis", c.sonar?.url)]);
    }
  }
  return actions;
}

function prTitle(c: GatekeeperClass): string {
  const number = c.pr?.number ?? null;
  return number === null ? "the pull request" : `PR #${number}`;
}

function prActions(classes: readonly GatekeeperClass[]): Cell[] {
  return classes.filter((c) => c.pr !== null).map((c) => ["Review ", maybeLink(prTitle(c), c.pr?.url), ` (${c.className})`]);
}

function countOf(data: GazetteData, disposition: string): number {
  return data.items.filter((i) => i.disposition === disposition).length;
}

function itemActions(data: GazetteData): Cell[] {
  const actions: Cell[] = [];
  const bugs = countOf(data, "suspected_bug");
  if (bugs > 0) actions.push([strong("Triage"), ` ${plural(bugs, "suspected implementation defect")} (`, link("Coroner's report", "#coroners-report"), "): a model's opinion, a person must judge it"]);
  const held = data.report.clusters.held;
  if (held > 0) actions.push([strong("Decide"), ` on ${plural(held, "held test")} (`, link("Held for questioning", "#held-for-questioning"), ")"]);
  return actions;
}

function loseEndActions(data: GazetteData): Cell[] {
  const actions: Cell[] = [];
  const parked = data.ledgerItems.filter((i) => i.status === "parked").length;
  if (parked > 0) actions.push([strong("Inspect"), ` ${plural(parked, "parked item")} (`, link("Most wanted", "#most-wanted"), ")"]);
  const infra = countOf(data, "infrastructure_error");
  if (infra > 0) actions.push([strong("Check"), ` ${plural(infra, "infrastructure error")}: the item is retried on the next run`]);
  return actions;
}

function unpublishedAction(data: GazetteData): Cell[] {
  if (data.gatekeeper.state === "present") return [];
  const accepted = data.items.filter((i) => i.disposition === "accepted").length;
  if (accepted === 0) return [];
  return [[strong("Publish"), ` ${plural(accepted, "accepted test")} with certificates (`, link("Obituaries", "#obituaries"), `): the Gatekeeper has not run, so no pull request exists`]];
}

/** Human review actions, most urgent first. */
export function reviewActions(data: GazetteData): Cell[] {
  const classes = data.gatekeeper.state === "present" ? data.gatekeeper.summary.classes : [];
  return [...gateActions(classes), ...itemActions(data), ...prActions(classes), ...unpublishedAction(data), ...loseEndActions(data)];
}

/** The edition of the Gatekeeper summary in use, when it is a corrected derivative. */
function editionOf(data: GazetteData): GatekeeperEdition | null {
  return data.gatekeeper.state === "present" ? data.gatekeeper.summary.edition : null;
}

function editionText(edition: GatekeeperEdition): string {
  const original = edition.originalFile ?? "the original summary";
  const from = edition.runLogFile ?? "run.jsonl";
  return `The Gatekeeper result in this Gazette comes from a corrected summary (${edition.file ?? "a derived file"}) derived on ${stamp(edition.derivedAt)} from the preserved original records (${from}, ${original}). The original edition's file, ${original}, is unchanged.`;
}

/** The corrected-edition notice at the top of the front page; null for the original edition. */
export function editionBanner(data: GazetteData): Block | null {
  const edition = editionOf(data);
  if (edition === null) return null;
  const blocks: Block[] = [paragraph(editionText(edition))];
  if (edition.note !== null) blocks.push(paragraph(edition.note));
  if (edition.discrepancies > 0) blocks.push(paragraph(`${plural(edition.discrepancies, "discrepancy", "discrepancies")} between the class files and the run log are listed in the corrected summary; the log's latest decision was used.`));
  return { kind: "box", title: "CORRECTED EDITION", blocks };
}

export function reviewDecisionSection(ctx: BuildContext): Section {
  const { data } = ctx;
  const actions = reviewActions(data);
  const headline = actions.length === 0 ? "No human review action is recorded." : `Human review needed: ${plural(actions.length, "action")}.`;
  const banner = editionBanner(data);
  const blocks: Block[] = [
    ...(banner === null ? [] : [banner]),
    paragraph(strong(headline)),
    ...(actions.length === 0 ? [] : [{ kind: "list", items: actions } as const]),
    {
      kind: "facts",
      items: [
        { label: "Elapsed time", value: elapsedText(data) },
        { label: "Coordinator running", value: runningText(data) },
        { label: "Phase transitions", value: data.runLog.present ? `${data.runLog.phaseTransitions} (planned: a new coordinator run after a finished one, for the Gatekeeper)` : "unknown" },
        { label: "Crash recoveries", value: data.runLog.present ? `${data.runLog.crashRecoveries} (a new coordinator run after one that never finished)` : "unknown" },
        { label: "Restarts", value: data.runLog.present ? `${data.runLog.restarts} (the coordinator started ${plural(data.runLog.starts, "time")})` : "unknown" },
        { label: "Spend", value: spendText(data) },
        { label: "Gate", value: gateText(data) },
      ],
    },
    paragraph("Elapsed time runs from the first to the last record of run.jsonl. The log cannot show whether anyone intervened; that is the operator's claim, not something derived here."),
  ];
  return { id: "review-decision", title: "Review decision", blocks };
}

// ---------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------

function baselineCount(value: number | null): string {
  return value === null ? "not available" : String(value);
}

/** The summary's rows; zeros are kept. */
export function summaryRows(data: GazetteData): (readonly [string, string, string])[] {
  const c = data.report.clusters;
  const m = data.report.mutations;
  const parked = data.ledgerItems.filter((i) => i.status === "parked").length;
  const registered = data.mutations.length;
  return [
    ["Original survivors", baselineCount(data.baseline.survived), data.baseline.note ?? `PIT status SURVIVED in the baseline (${data.baseline.source})`],
    ["Original uncovered", baselineCount(data.baseline.uncovered), data.baseline.note ?? `PIT status NO_COVERAGE in the baseline (${data.baseline.source})`],
    ["Candidate mutations registered", String(registered), "survivors plus uncovered mutations the plan turned into clusters"],
    ["Clusters attempted", String(c.attempted), "a recorded disposition other than already killed"],
    ["Clusters accepted", String(c.accepted), "test verified, audited and certified"],
    ["Clusters held", String(c.held), "the Auditor found an assertion unsupported or uncertain"],
    ["Clusters rejected", String(c.rejected), "no verified test within the allowed rounds"],
    ["Clusters deferred", String(c.deferred), "the Triager found no documented contract or no distinguishable mutation"],
    ["Agent failures", String(c.agentFailures), "an agent itself failed; not a finding about the cluster"],
    ["Parked items", String(parked), "stopped for a person (for example a conflict with an existing ref)"],
    ["Distinct verified mutations", String(m.distinctKilled), "newly killed by an accepted test"],
    ["Accepted tests", String(data.report.testsAccepted), "test files committed in the local clone"],
    ["Suspected bugs", String(c.suspectedBugs), "the Auditor says the test's expectation contradicts the documentation"],
    ["Unresolved mutations", String(m.unresolved), "not killed and not set aside"],
    ["Suspected equivalent", String(m.suspectedEquivalent), "an opinion of the Triager, not a finding"],
    ["Infrastructure errors", String(c.infrastructureErrors), "not rejections; retried on the next run"],
    ["Clusters still open", String(c.remainingOpen), "clusters with a mutation not yet settled"],
  ];
}

export function summarySection(ctx: BuildContext): Section {
  const rows = summaryRows(ctx.data).map(([measure, count, meaning]) => [measure, count, meaning] as Cell[]);
  return { id: "summary", title: "Summary", blocks: [table("Campaign counts (zeros are kept)", ["Measure", "Count", "Meaning"], rows)] };
}

// ---------------------------------------------------------------------------------------------
// Gate and pull requests
// ---------------------------------------------------------------------------------------------

/** Final or provisional comes only from the certificate's own certificate.json; the summary only says whether it is current. */
function finalState(ctx: BuildContext, id: string): string {
  const found = ctx.data.certificates.certificates.find((s) => s.file.certificate_id === id);
  if (found === undefined) return ", final/provisional unknown (no certificate.json for it in this state)";
  return found.file.provisional ? ", provisional" : ", final";
}

function certificatesCell(ctx: BuildContext, c: GatekeeperClass): Cell {
  if (c.certificates.length === 0) return "none";
  return joinCells(
    c.certificates.map((x) => {
      const state = finalState(ctx, x.id);
      const superseded = x.current === false ? ", superseded" : "";
      const replaces = x.supersedes === null ? "" : `, supersedes ${x.supersedes.slice(0, 12)}`;
      return [code(x.id.slice(0, 12)), `${state}${superseded}${replaces}`];
    }),
    "; ",
  );
}

function sonarCell(c: GatekeeperClass): Cell {
  const { sonar } = c;
  const status = sonar?.status ?? null;
  if (sonar === null || status === null) return "no result";
  const date = sonar.analysisDate === null ? "" : ` (${stamp(sonar.analysisDate)})`;
  return [maybeLink(status, sonar.url), date];
}

function prCell(c: GatekeeperClass): Cell {
  if (c.pr === null) return "none";
  return maybeLink(c.pr.number === null ? "pull request" : `#${c.pr.number}`, c.pr.url);
}

function gateRow(ctx: BuildContext, c: GatekeeperClass): Cell[] {
  return [
    c.className,
    c.branch ?? "n/a",
    c.head === null ? "n/a" : code(c.head.slice(0, 10)),
    prCell(c),
    sonarCell(c),
    c.correctionRounds === null ? "n/a" : String(c.correctionRounds),
    c.blocker ?? "none",
    certificatesCell(ctx, c),
  ];
}

export function gateSection(ctx: BuildContext): Section {
  const gk = ctx.data.gatekeeper;
  if (gk.state === "absent") {
    return { id: "gate", title: "Gate and pull requests", blocks: [paragraph("Gatekeeper: not run. The state holds no gatekeeper/summary.json, so there is no pull request or SonarQube result to report.")] };
  }
  if (gk.state === "invalid") {
    return { id: "gate", title: "Gate and pull requests", blocks: [paragraph(`Gatekeeper: the summary exists but cannot be read (${gk.error}). Nothing from it is shown.`)] };
  }
  const edition = gk.summary.edition;
  const head = ["Class", "Branch", "Head", "Pull request", "SonarQube", "Correction rounds", "Blocker", "Certificates"];
  return {
    id: "gate",
    title: "Gate and pull requests",
    blocks: [
      ...(edition === null ? [] : [paragraph([strong("CORRECTED EDITION. "), editionText(edition)])]),
      paragraph(`${gateText(ctx.data)}. Summary generated ${stamp(gk.summary.generatedAt)}.`),
      table("Gatekeeper result per class", head, gk.summary.classes.map((c) => gateRow(ctx, c))),
    ],
  };
}
