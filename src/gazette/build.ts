/** Assembles the Gazette document from the collected data. */
import type { GazetteData } from "./collect.js";
import type { GazetteDocument, Section } from "./doc.js";
import { featuredSection } from "./featured.js";
import { actionListSection, atAGlanceSection, gateSection, reviewDecisionSection, summarySection, type BuildContext } from "./front.js";
import { incidentSection } from "./incident.js";
import { certificatesSection, ledgerSection, notesSection, timelineSection } from "./ledger.js";
import { makeLookup } from "./lookup.js";
import type { PublishContext } from "./publish.js";
import { coronerSection, heldSection, mostWantedSection, obituariesSection } from "./themed.js";

/**
 * The sections in reading order. The at-a-glance box, review decision, summary, gate, incident report and ledger are always there;
 * the others are hidden when empty.
 */
export function buildSections(ctx: BuildContext): Section[] {
  const optional = [featuredSection, obituariesSection, coronerSection, heldSection, mostWantedSection];
  const [featured, obituaries, coroner, held, wanted] = optional.map((make) => make(ctx));
  const sections: (Section | null)[] = [
    atAGlanceSection(ctx),
    reviewDecisionSection(ctx),
    summarySection(ctx),
    gateSection(ctx),
    featured ?? null,
    obituaries ?? null,
    coroner ?? null,
    held ?? null,
    wanted ?? null,
    actionListSection(ctx),
    incidentSection(ctx),
    ledgerSection(ctx),
    timelineSection(ctx),
    certificatesSection(ctx),
    notesSection(ctx),
  ];
  return sections.filter((s): s is Section => s !== null);
}

/**
 * Builds the document. `hrefBase` is the path from the output directory to the state directory with a trailing "/"
 * (empty when they are the same), so certificate links work wherever the files are written.
 */
export function buildDocument(data: GazetteData, hrefBase = "", publish?: PublishContext): GazetteDocument {
  const ctx: BuildContext = { data, lookup: makeLookup(data), hrefBase, ...(publish === undefined ? {} : { publish }) };
  return {
    campaign: data.report.campaign,
    dateUtc: data.generatedAt.slice(0, 10),
    generatedAt: data.generatedAt,
    sections: buildSections(ctx),
  };
}
