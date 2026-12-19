/** Front-page sections: the review decision, the summary counts and the gate. */
import type { GazetteData } from "./collect.js";
import { code, joinCells, link, maybeLink, paragraph, strong, table, type Block, type Cell, type Section, type Span } from "./doc.js";
import { COST_LABEL, COST_QUALIFIER, duration, plural, stamp, usd } from "./format.js";
import { killFacts, type KillFacts } from "./current.js";
import { classPasses, type GatekeeperClass, type GatekeeperEdition } from "./gatekeeper.js";
import type { Lookup } from "./lookup.js";
import type { PublishContext } from "./publish.js";

export interface BuildContext {
  readonly data: GazetteData;
  readonly lookup: Lookup;
  /** Prefix that turns a state-relative path into a link from the output directory ("" when they are the same). */
  readonly hrefBase: string;
  /** Set for a published edition: which certificates the repository holds in full. Absent for the default edition. */
  readonly publish?: PublishContext;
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

interface GateActions {
  /** Classes that carry a blocker. */
  readonly blockers: Cell[];
  /** Classes without a blocker whose SonarQube status is not OK. */
  readonly failing: Cell[];
}

function gateActions(classes: readonly GatekeeperClass[]): GateActions {
  const blockers: Cell[] = [];
  const failing: Cell[] = [];
  for (const c of classes) {
    const status = c.sonar?.status ?? null;
    if (c.blocker !== null) {
      blockers.push([strong("Blocker"), ` for ${c.className}: ${c.blocker}`, ...optionalLink("PR", c.pr?.url)]);
    } else if (status !== null && status !== "OK") {
      failing.push([strong("Gate not passing"), ` for ${c.className}: SonarQube status ${status}`, ...optionalLink("analysis", c.sonar?.url)]);
    }
  }
  return { blockers, failing };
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
  return [[strong("Publish"), ` ${plural(accepted, "accepted change")} with certificates (`, link("Obituaries", "#obituaries"), `): the Gatekeeper has not run, so no pull request exists`]];
}

/** The review actions: the Gatekeeper's blockers apart from everything else, each most urgent first. */
export function reviewActionGroups(data: GazetteData): { readonly blockers: Cell[]; readonly others: Cell[] } {
  const classes = data.gatekeeper.state === "present" ? data.gatekeeper.summary.classes : [];
  const gate = gateActions(classes);
  return { blockers: gate.blockers, others: [...gate.failing, ...itemActions(data), ...prActions(classes), ...unpublishedAction(data), ...loseEndActions(data)] };
}

/** Every human review action, blockers first. */
export function reviewActions(data: GazetteData): Cell[] {
  const { blockers, others } = reviewActionGroups(data);
  return [...blockers, ...others];
}

/** How many actions the review decision lists besides the blockers. */
export const MAX_OTHER_ACTIONS = 5;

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

export const ACTION_LIST_ID = "action-list";

/** The kill counts: distinct, certified by final certificates, provisional only. */
export function killsOf(data: GazetteData): KillFacts {
  return killFacts(data.certificateIndex, data.report.mutations.distinctKilled);
}

function killsText(k: KillFacts): string {
  if (k.certified === null || k.provisional === null) return `${k.distinct} distinct mutations newly killed (from the outcomes ledger; no current certificate to split them)`;
  return `${k.distinct} distinct mutations newly killed: ${k.certified} certified by final certificates, ${k.provisional} by provisional certificates only`;
}

function crewText(data: GazetteData): string {
  const log = data.runLog;
  return !log.present || log.crewSeconds === null ? "unknown (no usable run.jsonl)" : duration(log.crewSeconds);
}

function totalElapsedText(data: GazetteData): string {
  const log = data.runLog;
  return !log.present || log.wallSeconds === null ? "unknown (no usable run.jsonl)" : duration(log.wallSeconds);
}

interface GateFacts {
  readonly passing: string;
  readonly pullRequests: string;
  readonly blocked: string;
}

function gateFacts(data: GazetteData): GateFacts {
  const gk = data.gatekeeper;
  if (gk.state === "absent") return { passing: "not run", pullRequests: "0 (the Gatekeeper has not run)", blocked: "none recorded (the Gatekeeper has not run)" };
  if (gk.state === "invalid") return { passing: "unknown (the gatekeeper summary cannot be read)", pullRequests: "unknown", blocked: "unknown" };
  const classes = gk.summary.classes;
  return {
    passing: `${classes.filter(classPasses).length} of ${plural(classes.length, "class", "classes")}`,
    pullRequests: String(classes.filter((c) => c.pr !== null).length),
    blocked: String(classes.filter((c) => c.blocker !== null).length),
  };
}

function provenanceText(data: GazetteData): string | null {
  const edition = editionOf(data);
  if (edition !== null) {
    return `Classes passing, draft PRs, blocked classes and which certificates are current (so the certified and provisional kills) come from the corrected summary ${edition.file ?? ""}`.trimEnd() + ". Everything else comes from the ledgers and the run log. The original edition is unchanged.";
  }
  return data.gatekeeper.state === "present" ? "Classes passing, draft PRs, blocked classes and current certificates come from the Gatekeeper's own summary; everything else from the ledgers and the run log." : null;
}

function publishedText(publish: PublishContext): Cell {
  const full = publish.published.size;
  const rest = publish.total - full;
  return [
    `${plural(full, "certificate")} of ${publish.total} ${full === 1 ? "is" : "are"} published in full and can be replayed from this repository; `,
    rest === 0 ? "none is held back. " : `the other ${rest} ${rest === 1 ? "is" : "are"} listed by hash in the `,
    ...(rest === 0 ? [] : [link("manifest", publish.manifestHref), "."]),
  ];
}

/** A compact box of the key facts: short lines only, so it reads on a 360 px phone. */
export function atAGlanceSection(ctx: BuildContext): Section {
  const { data } = ctx;
  const gate = gateFacts(data);
  const fact = (label: string, value: string): Cell => [strong(`${label}:`), ` ${value}`];
  const actions = reviewActions(data).length;
  const provenance = provenanceText(data);
  const items: Cell[] = [
    fact("Verified kills", killsText(killsOf(data))),
    fact("Accepted changes", `${data.acceptedChanges} in ${plural(data.acceptedTestFiles, "distinct test file")}`),
    fact("Classes passing the gate", gate.passing),
    fact("Draft PRs opened", gate.pullRequests),
    fact("Blocked classes", gate.blocked),
    fact("Crew duration", `${crewText(data)} (the crew run itself)`),
    fact("Total elapsed", `${totalElapsedText(data)} (first to last record, Gatekeeper included)`),
    fact(COST_LABEL, `${usd(data.report.cost.totalChargedUsd, 2)} ${COST_QUALIFIER}`),
  ];
  const blocks: Block[] = [{ kind: "list", items }];
  if (provenance !== null) blocks.push(paragraph(provenance));
  if (ctx.publish !== undefined) blocks.push(paragraph(publishedText(ctx.publish)));
  if (actions > 0) blocks.push(paragraph([`${plural(actions, "review action")}: `, link("full action list", `#${ACTION_LIST_ID}`), "."]));
  return { id: "at-a-glance", title: "At a glance", blocks: [{ kind: "box", title: "The campaign in numbers", blocks }] };
}

/** Every review action, for the box and the review decision to link to; null when there is none. */
export function actionListSection(ctx: BuildContext): Section | null {
  const actions = reviewActions(ctx.data);
  if (actions.length === 0) return null;
  return {
    id: ACTION_LIST_ID,
    title: "Full action list",
    blocks: [paragraph(`All ${plural(actions.length, "review action")}, blockers first. The review decision at the top shows the blockers and the first ${MAX_OTHER_ACTIONS} of the others.`), { kind: "list", items: actions }],
  };
}

export function reviewDecisionSection(ctx: BuildContext): Section {
  const { data } = ctx;
  const { blockers, others } = reviewActionGroups(data);
  const total = blockers.length + others.length;
  const shown = others.slice(0, MAX_OTHER_ACTIONS);
  const hidden = others.length - shown.length;
  const headline = total === 0 ? "No human review action is recorded." : `Human review needed: ${plural(total, "action")}.`;
  const banner = editionBanner(data);
  const listed = [...blockers, ...shown];
  const blocks: Block[] = [
    ...(banner === null ? [] : [banner]),
    paragraph(strong(headline)),
    ...(listed.length === 0 ? [] : [{ kind: "list", items: listed } as const]),
    ...(hidden > 0 ? [paragraph([`${plural(hidden, "more action")} in the `, link("full action list", `#${ACTION_LIST_ID}`), "."])] : []),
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
  const kills = killsOf(data);
  const ledgerKills = m.distinctKilled;
  const killMeaning =
    kills.source === "certificates"
      ? `newly killed by accepted tests, from the current certificates (claimed plus additional kills, each mutation once)${kills.distinct === ledgerKills ? "" : `; the outcomes ledger records ${ledgerKills} killed`}`
      : "newly killed by an accepted test, from the outcomes ledger (no current certificate to count from)";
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
    ["Distinct verified mutations", String(kills.distinct), killMeaning],
    ["Verified and externally certified", kills.certified === null ? "not available" : String(kills.certified), "covered by a final certificate: SonarQube OK at the exact published head"],
    ["Verified, provisional only", kills.provisional === null ? "not available" : String(kills.provisional), "covered only by provisional certificates (no passing SonarQube result for the final commit)"],
    ["Accepted changes", String(data.acceptedChanges), "accepted items whose test was committed in the local clone; one change each"],
    ["Distinct test files", String(data.acceptedTestFiles), "test files those changes went into; several changes can extend one file"],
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

/** Final or provisional comes only from the certificate's own certificate.json (found by full id); the summary only says whether it is current. */
function finalState(ctx: BuildContext, id: string): string {
  const found = ctx.data.certificateIndex.byId.get(id);
  if (found === undefined) return ", final/provisional unknown (no certificate.json for it in this state)";
  return found.provisional ? ", provisional" : ", final";
}

function supersededText(ctx: BuildContext, c: GatekeeperClass, x: GatekeeperClass["certificates"][number]): string {
  const found = ctx.data.certificateIndex.byId.get(x.id);
  if (x.current !== false && found?.state !== "superseded") return "";
  const successor = found?.supersededBy ?? c.certificates.find((y) => (y.supersedes ?? "").split(", ").includes(x.id))?.id ?? null;
  return successor === null ? ", superseded" : `, superseded by ${successor.slice(0, 12)}`;
}

function certificatesCell(ctx: BuildContext, c: GatekeeperClass): Cell {
  if (c.certificates.length === 0) return "none";
  return joinCells(
    c.certificates.map((x) => {
      const replaces = x.supersedes === null ? "" : `, supersedes ${x.supersedes.split(", ").map((s) => s.slice(0, 12)).join(", ")}`;
      return [code(x.id.slice(0, 12)), `${finalState(ctx, x.id)}${supersededText(ctx, c, x)}${replaces}`];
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
