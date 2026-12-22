/** One review queue for both pages and the optional, deliberately less detailed notification. */
import type { GazetteData } from "./collect.js";
import { joinCells, link, maybeLink, paragraph, strong, type Block, type Cell, type Section } from "./doc.js";
import { plural, testLabel } from "./format.js";
import { ACTION_LIST_ID, killsOf, reviewActions, type BuildContext } from "./front.js";
import { classPasses, type GatekeeperClass } from "./gatekeeper.js";
import { certificateHref, verifyCommand } from "./themed.js";

function ready(c: GatekeeperClass): boolean {
  return classPasses(c) && c.pr !== null && (c.pr.number !== null || c.pr.url !== null);
}

function issues(data: GazetteData): string[] {
  const count = (status: string) => data.ledgerItems.filter(i => i.status === status).length;
  const c = data.report.clusters;
  const result: string[] = [];
  const add = (n: number, label: string) => { if (n > 0) result.push(plural(n, label)); };
  add(count("queued"), "queued item");
  add(count("failed"), "failed item");
  add(count("parked"), "parked item");
  add(c.agentFailures, "agent failure");
  add(data.items.filter(i => i.disposition === "infrastructure_error").length, "infrastructure error");
  add(c.held, "held test");
  add(c.suspectedBugs, "suspected defect");
  add(data.certificates.problems.length, "unreadable certificate");
  if (data.runLog.tornLastLine || data.runLog.corruptLines) result.push("damaged log");
  if (data.gatekeeper.state !== "present") result.push(`Gatekeeper summary ${data.gatekeeper.state}`);
  if (data.completion?.crew) result.push(`crew exit ${data.completion.crew}`);
  if (data.completion?.gate) result.push(`Gatekeeper exit ${data.completion.gate}`);
  return result;
}

function review(data: GazetteData) {
  const gate = data.gatekeeper;
  const classes = gate.state === "present" ? gate.summary.classes : [];
  const drafts = classes.filter(ready);
  const pending = classes.filter(c => !ready(c));
  const accepted = new Set(data.items.filter(i => i.disposition === "accepted").map(i => i.className));
  const unreported = [...accepted].filter(name => !classes.some(c =>
    c.qualifiedName === name || c.className === name || (!c.qualifiedName && name.endsWith("." + c.className))));
  const missing = gate.state !== "present";
  const log = data.runLog;
  const status = !log.present ? "Run status unknown" : log.finished ? "Run finished" : "Finish unconfirmed";
  const k = killsOf(data);
  const coverage = k.certified === null ? `${k.distinct} caught · certificate split unknown`
    : `${k.distinct} caught · ${k.certified} covered by final certificates · ${k.provisional} provisional only`;
  const warnings = issues(data);
  const blocked = pending.filter(c => c.blocker !== null).length;
  if (blocked) warnings.unshift(plural(blocked, "blocked class", "blocked classes"));
  if (unreported.length) warnings.push(plural(unreported.length, "class without gate evidence", "classes without gate evidence"));
  const failing = pending.filter(c => !c.blocker && c.sonar?.status && c.sonar.status !== "OK").length;
  if (failing) warnings.push(plural(failing, "non-passing gate"));
  const attention = warnings.join(", ") || "No failures or holds recorded";
  const corrected = gate.state === "present" && gate.summary.edition !== null;
  return { status, drafts, pending, unreported, missing, coverage, attention, corrected };
}

/** Export only counts, status and numeric PR identifiers. No run text, paths, PR URLs or model output. */
export function morningBrief(data: GazetteData): string {
  const r = review(data);
  const ids = r.drafts.flatMap(c => c.pr?.number == null ? [] : [`#${c.pr.number}`]).slice(0, 5);
  const waiting = r.pending.length + r.unreported.length;
  const queue = r.missing ? "Drafts and approvals unknown" :
    `Review ${plural(r.drafts.length, "draft")}${ids.length ? " " + ids.join(" ") : ""} · ${plural(waiting, "class", "classes")} awaiting approval or publication`;
  const started = data.runLog.startedAt;
  const when = started && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(started) && started.endsWith("Z")
    ? " · started " + started.slice(0, 16).replace("T", " ") + " UTC" : "";
  return [r.status + when, queue, r.attention, r.coverage].join("\n");
}

function shortlist(items: Cell[]): Cell {
  if (!items.length) return "None recorded";
  const first = items.slice(0, 5);
  if (items.length > first.length) first.push(`+${items.length - first.length} more`);
  return [strong(String(items.length)), " · ", ...joinCells(first)];
}

function example(ctx: BuildContext): Block[] {
  const f = ctx.data.featured;
  if (!f || !f.statuses.ok || !f.statuses.mutationsCompared) return [];
  const cert = f.certificate;
  const state = ctx.data.certificateIndex.byId.get(cert.file.certificate_id)?.state;
  if (state === "superseded") return [];
  const killed = f.statuses.rows.find(row => row.status === "KILLED");
  const n = f.statuses.mutationsCompared;
  const tests = new Set([...f.killingTests, ...f.additionalKillingTests]
    .filter(t => t.includes(cert.file.body.test.className)).map(testLabel));
  const count = tests.size ? `${plural(tests.size, "generated test")} · ` : "";
  const replay = verifyCommand(ctx, cert);
  return [paragraph([
    strong(ctx.lookup.className(f.className)), ` (${state}) · ${count}`,
    strong(`${killed?.before ?? 0}/${n} → ${killed?.after ?? 0}/${n} caught`), " · ",
    link(replay ? "Certificate" : "Manifest only", certificateHref(ctx, cert)), " · ",
    link(replay ? "How to replay" : "Case details", "#featured-case"),
  ])];
}

export function morningSection(ctx: BuildContext): Section {
  const r = review(ctx.data);
  const label = (c: GatekeeperClass) => ctx.lookup.className(c.qualifiedName ?? c.className);
  const drafts = r.drafts.map(c => maybeLink(c.pr?.number == null ? label(c) : `#${c.pr.number}`, c.pr?.url));
  const waiting = r.pending.map(c => maybeLink(`${label(c)} (${c.blocker ? "blocked" : classPasses(c) ? "no draft" : c.sonar?.status ?? "gate pending"})`, c.sonar?.url ?? c.pr?.url));
  waiting.push(...r.unreported.map(name => ctx.lookup.className(name) + " (no gate record)"));
  return {
    id: "what-to-review-this-morning", title: "What to review this morning",
    blocks: [
      paragraph([strong(r.status), r.corrected ? " · corrected edition" : "", " · ", r.coverage]),
      { kind: "facts", items: [
        { label: "Draft PRs ready for review", value: r.missing ? "Unknown" : shortlist(drafts) },
        { label: "Classes awaiting approval or publication", value: r.missing && !waiting.length ? "Unknown" : shortlist(waiting) },
        { label: "Investigate", value: r.attention },
      ] },
      ...example(ctx),
      paragraph(joinCells([link("All PRs and blockers", "#gate"), link("Incidents", "#incident-report"),
        ...(reviewActions(ctx.data).length ? [link("All actions", "#" + ACTION_LIST_ID)] : []),
        ...(ctx.data.runLog.timelines.length ? [link("Agent timeline", "#agent-timeline")] : []),
        ...(ctx.data.certificates.certificates.length || ctx.data.certificates.problems.length ? [link("Certificates", "#certificates")] : [])], " · ")),
    ],
  };
}
