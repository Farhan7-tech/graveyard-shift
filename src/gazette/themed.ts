/**
 * Themed sections. Each is short and returns null (is hidden) when it has nothing to show; the summary keeps the zeros.
 */
import { compareCodeUnits } from "../compare.js";
import type { AssertionAudit, AuditVerdict } from "../contracts.js";
import type { ItemRecord, MutationRecord } from "../pipeline/outcomes.js";
import { code, joinCells, link, paragraph, table, type Block, type Cell, type Section, type Span } from "./doc.js";
import { clip, plural, testLabel } from "./format.js";
import type { BuildContext } from "./front.js";
import type { StateCertificate } from "./certificates.js";
import { PRIVATE_ARCHIVE_NOTE } from "./publish.js";

const MAX_LISTED = 6;
const REASON_CLIP = 500;

/**
 * The command that replays a certificate from a fresh clone. In a published edition it names the copy in the
 * repository and the id to trust; null when the repository does not hold the certificate.
 */
export function verifyCommand(ctx: BuildContext, cert: StateCertificate): string | null {
  if (ctx.publish === undefined) return `npx tsx scripts/verify-certificate.ts ${ctx.data.stateName}/${cert.relPath}`;
  const held = ctx.publish.published.get(cert.dirName);
  return held === undefined ? null : `npx tsx scripts/verify-certificate.ts ${ctx.publish.stateName}/${held.dir} --expect-id ${cert.file.certificate_id}`;
}

/** The replay command as a cell; the note about the private archive in a published edition for a certificate the repository does not hold. */
export function replayCell(ctx: BuildContext, cert: StateCertificate): Cell {
  const command = verifyCommand(ctx, cert);
  return command === null ? PRIVATE_ARCHIVE_NOTE : code(command);
}

export function certificateHref(ctx: BuildContext, cert: StateCertificate): string {
  if (ctx.publish !== undefined) return ctx.publish.published.get(cert.dirName)?.href ?? ctx.publish.manifestHref;
  return `${ctx.hrefBase}${cert.relPath.split("/").map(encodeURIComponent).join("/")}/certificate.md`;
}

/**
 * The link to a certificate: the first `length` characters of its id (with `prefix`) as text. A certificate the
 * published edition does not hold is shown by its full id and links to the manifest.
 */
export function certificateLink(ctx: BuildContext, cert: StateCertificate, length: number, prefix = ""): Span[] {
  const id = cert.file.certificate_id;
  if (ctx.publish !== undefined && !ctx.publish.published.has(cert.dirName)) return [prefix, link(id, certificateHref(ctx, cert))];
  return [link(`${prefix}${id.slice(0, length)}`, certificateHref(ctx, cert))];
}

/** "2 claimed + 4 additional": the certificate's kills, the two kinds apart. */
export function killCountText(cert: StateCertificate): string {
  return `${cert.file.body.claimed.length} claimed + ${cert.file.body.additionalKills?.length ?? 0} additional`;
}

function limited(labels: readonly string[]): string {
  const shown = labels.slice(0, MAX_LISTED).join("; ");
  const more = labels.length - MAX_LISTED;
  return more > 0 ? `${shown}; and ${more} more` : shown;
}

// ---------------------------------------------------------------------------------------------
// Obituaries
// ---------------------------------------------------------------------------------------------

function killedBy(mutations: readonly MutationRecord[], itemId: string): MutationRecord[] {
  return mutations.filter((m) => m.state === "killed" && m.itemId === itemId);
}

function killingTests(killed: readonly MutationRecord[]): string[] {
  const names = new Set<string>();
  for (const m of killed) for (const t of (m.test ?? "").split("|")) if (t !== "") names.add(testLabel(t));
  return [...names].sort(compareCodeUnits);
}

/** The item's current certificate (found by full id through the supersession chain), or the superseded ones when no current one is in the state. */
function certificateCell(ctx: BuildContext, itemId: string): Cell {
  const index = ctx.data.certificateIndex;
  const current = index.currentByItem.get(itemId);
  if (current !== undefined) {
    const cert = current.cert;
    return [...certificateLink(ctx, cert, 12, "certificate "), ` (${current.state}; ${killCountText(cert)} kills)`];
  }
  const old = index.entries.filter((e) => e.cert.itemId === itemId);
  if (old.length === 0) return "no certificate found";
  return ["no current certificate in this state; superseded: ", ...joinCells(old.map((e) => certificateLink(ctx, e.cert, 12)))];
}

function obituaryRow(ctx: BuildContext, item: ItemRecord): Cell[] {
  const killed = killedBy(ctx.data.mutations, item.itemId);
  return [
    ctx.lookup.clusterLabel(item.clusterId),
    killed.length === 0 ? "none recorded" : limited(killed.map((m) => ctx.lookup.mutation(m))),
    killed.length === 0 ? "n/a" : limited(killingTests(killed)),
    code(item.commit === null ? "n/a" : item.commit.slice(0, 10)),
    certificateCell(ctx, item.itemId),
  ];
}

/** Verified detections: accepted tests with the mutations they killed. */
export function obituariesSection(ctx: BuildContext): Section | null {
  const accepted = ctx.data.items.filter((i) => i.disposition === "accepted");
  if (accepted.length === 0) return null;
  return {
    id: "obituaries",
    title: "Obituaries",
    blocks: [
      paragraph(`${plural(accepted.length, "accepted change")}. Each killed mutation was reported KILLED by a named test in the verifier; the certificate replays it.`),
      table("Verified detections", ["Cluster", "Mutations killed", "Killing test", "Commit", "Certificate"], accepted.map((i) => obituaryRow(ctx, i))),
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Coroner's report and Held for questioning
// ---------------------------------------------------------------------------------------------

function quoteText(a: AssertionAudit): Cell[] {
  return a.quotes.map((q) => [
    ` Quote from ${q.sourceKind} `,
    code(clip(q.sourceId, 60)),
    `: ${JSON.stringify(clip(q.quote, 200))}${q.verified ? "" : " (the quote was NOT FOUND in the source)"}`,
  ]);
}

function assertionRow(label: string, a: AssertionAudit): Cell[] {
  return [
    label,
    a.disposition,
    [code(clip(a.code, 200)), ` (test line ${a.line})`],
    code(clip(a.expected, 120)),
    [clip(a.explanation, REASON_CLIP), ...joinCells(quoteText(a), "")],
  ];
}

function fallbackRow(label: string, item: ItemRecord): Cell[] {
  const reasons = item.reasons.length === 0 ? "no reason recorded" : clip(item.reasons.join("; "), REASON_CLIP);
  return [label, item.disposition, "no audit record in the state", "n/a", reasons];
}

function auditRows(ctx: BuildContext, item: ItemRecord, audit: AuditVerdict | undefined, wanted: readonly string[]): Cell[][] {
  const label = ctx.lookup.clusterLabel(item.clusterId);
  const rows = (audit?.assertions ?? []).filter((a) => wanted.includes(a.disposition)).map((a) => assertionRow(label, a));
  return rows.length > 0 ? rows : [fallbackRow(label, item)];
}

const AUDIT_HEAD = ["Cluster", "Auditor", "Assertion", "Expected value", "Reason"];

/** Suspected implementation defects. */
export function coronerSection(ctx: BuildContext): Section | null {
  const bugs = ctx.data.items.filter((i) => i.disposition === "suspected_bug");
  if (bugs.length === 0) return null;
  const rows = bugs.flatMap((i) => auditRows(ctx, i, ctx.data.audits.get(i.itemId), ["CONTRADICTS"]));
  return {
    id: "coroners-report",
    title: "Coroner's report",
    blocks: [
      paragraph(`${plural(bugs.length, "suspected implementation defect")}. The Auditor is a language model: it says the test's expectation contradicts the documentation. That may be a defect in the code or a wrong reading; a person must decide.`),
      table("Suspected defects", AUDIT_HEAD, rows),
    ],
  };
}

/** Tests the Auditor would not vouch for. */
export function heldSection(ctx: BuildContext): Section | null {
  const held = ctx.data.items.filter((i) => i.disposition === "held_unsupported" || i.disposition === "uncertain");
  if (held.length === 0) return null;
  const rows = held.flatMap((i) => auditRows(ctx, i, ctx.data.audits.get(i.itemId), ["UNSUPPORTED", "UNCERTAIN", "CONTRADICTS"]));
  return {
    id: "held-for-questioning",
    title: "Held for questioning",
    blocks: [
      paragraph(`${plural(held.length, "test")} passed verification but the Auditor (a language model) did not find every assertion supported by the sources. None was committed as accepted.`),
      table("Assertions the Auditor did not support", AUDIT_HEAD, rows),
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Most wanted
// ---------------------------------------------------------------------------------------------

const WANTED_DISPOSITIONS: ReadonlySet<string> = new Set(["deferred", "rejected", "agent_failure", "infrastructure_error"]);

function wantedStatus(item: ItemRecord): string {
  return item.disposition.replaceAll("_", " ");
}

function parkedReason(ctx: BuildContext, itemId: string): string {
  const note = ctx.data.runLog.notes.findLast((n) => n.event === "item.parked" && n.item === itemId);
  return note === undefined || note.text === "" ? "no reason recorded in the log" : clip(note.text, REASON_CLIP);
}

function wantedRows(ctx: BuildContext): Cell[][] {
  const items = ctx.data.items.filter((i) => WANTED_DISPOSITIONS.has(i.disposition));
  const recorded = new Set(ctx.data.items.map((i) => i.itemId));
  const rows: Cell[][] = items.map((i) => [ctx.lookup.clusterLabel(i.clusterId), wantedStatus(i), clip(i.reasons.join("; ") || "no reason recorded", REASON_CLIP)]);
  for (const q of ctx.data.ledgerItems.filter((i) => i.status === "parked" && !recorded.has(i.id))) {
    rows.push([ctx.lookup.clusterLabel(q.key), "parked", parkedReason(ctx, q.id)]);
  }
  return rows;
}

const MAX_UNRESOLVED_ROWS = 25;

function unresolvedBlock(ctx: BuildContext): Cell[][] {
  return ctx.data.mutations
    .filter((m) => m.state === "unresolved")
    .slice(0, MAX_UNRESOLVED_ROWS)
    .map((m) => [ctx.lookup.mutation(m), code(m.key.slice(0, 10))]);
}

/** Unresolved, deferred and parked work, with reasons. */
export function mostWantedSection(ctx: BuildContext): Section | null {
  const rows = wantedRows(ctx);
  const unresolved = ctx.data.report.mutations.unresolved;
  if (rows.length === 0 && unresolved === 0) return null;
  const blocks: Block[] = [];
  if (rows.length > 0) blocks.push(table("Work that ended without an accepted test", ["Cluster", "Status", "Reason"], rows));
  if (unresolved > 0) {
    const hidden = unresolved - MAX_UNRESOLVED_ROWS;
    blocks.push(table(`Unresolved mutations (${unresolved})`, ["Mutation", "Key"], unresolvedBlock(ctx)));
    if (hidden > 0) blocks.push(paragraph(`${hidden} more unresolved mutations are not listed; the outcomes ledger has them all.`));
  }
  return { id: "most-wanted", title: "Most wanted", blocks };
}
