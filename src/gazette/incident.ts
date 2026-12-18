/** The incident report: restarts, recoveries, infrastructure errors and warnings. Always shown, zeros included. */
import type { Block, Cell, Section } from "./doc.js";
import { code, paragraph, table } from "./doc.js";
import { clip, plural, stamp } from "./format.js";
import type { BuildContext } from "./front.js";
import { INCIDENT_EVENTS } from "./run-log.js";

const MAX_NOTES = 12;

function countRows(ctx: BuildContext): Cell[][] {
  const log = ctx.data.runLog;
  const unknown = log.present ? null : "unknown (no run log)";
  const counts = log.counts;
  const infra = ctx.data.items.filter((i) => i.disposition === "infrastructure_error").length;
  const rows: Cell[][] = [
    ["phase transitions (planned)", unknown ?? String(log.phaseTransitions)],
    ["crash recoveries", unknown ?? String(log.crashRecoveries)],
    ["coordinator restarts", unknown ?? String(log.restarts)],
    ["distinct coordinator runs in the log", unknown ?? String(log.runs)],
    ["items that ended in an infrastructure error", String(infra)],
  ];
  for (const e of INCIDENT_EVENTS) rows.push([e.label, unknown ?? String(counts[e.event] ?? 0)]);
  return rows;
}

function noteRows(ctx: BuildContext): Cell[][] {
  const notes = ctx.data.runLog.notes;
  return notes.slice(0, MAX_NOTES).map((n) => [stamp(n.ts), code(n.event), n.item === null ? "n/a" : ctx.lookup.itemLabel(n.item), clip(n.text, 300)]);
}

function damageText(ctx: BuildContext): string {
  const log = ctx.data.runLog;
  if (!log.present) return "No run log was found.";
  const torn = log.tornLastLine ? "the last log line was torn (cut short by a kill)" : "no torn last line";
  return `Run log: ${plural(log.records, "record")}; ${torn}; ${plural(log.corruptLines, "corrupt line")}.`;
}

export function incidentSection(ctx: BuildContext): Section {
  const blocks: Block[] = [
    paragraph(`${damageText(ctx)} A planned phase transition (a new coordinator run after a finished one that starts Gatekeeper items), a crash recovery (a new run after one that never finished, including an automatic restart by the service manager) and a manual restart are counted separately.`),
    table("Incident counts (zeros are kept)", ["Event", "Count"], countRows(ctx)),
  ];
  const notes = noteRows(ctx);
  if (notes.length > 0) {
    blocks.push(table("Failures, stops and warnings in log order", ["Time", "Event", "Cluster", "Detail"], notes));
    const hidden = ctx.data.runLog.notes.length - notes.length;
    if (hidden > 0) blocks.push(paragraph(`${hidden} more are in run.jsonl.`));
  }
  return { id: "incident-report", title: "Incident report", blocks };
}
