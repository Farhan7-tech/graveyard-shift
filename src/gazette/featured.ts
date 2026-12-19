/** The "Featured case" box, rendered only from one certificate's own data and archived files. */
import type { CertificateAssertion, CertificateMutation } from "../certificate/certificate.js";
import type { FeaturedCase, StateCertificate } from "./certificates.js";
import { code, paragraph, table, type Block, type Cell, type Section } from "./doc.js";
import { clip, lastSegment, testLabel } from "./format.js";
import type { BuildContext } from "./front.js";
import { certificateLink, killCountText, replayCell } from "./themed.js";

function mutationRow(m: CertificateMutation): Cell[] {
  return [String(m.line), lastSegment(m.mutator), clip(m.description, 160), m.before, m.after];
}

/** killed / total as a percentage with two decimals; "n/a" when the class has no mutation to count. */
function scoreText(killed: number, total: number): string {
  return total === 0 ? `${killed} / ${total} (n/a)` : `${killed} / ${total} (${((killed / total) * 100).toFixed(2)}%)`;
}

function statusBlocks(featured: FeaturedCase): Block[] {
  const s = featured.statuses;
  if (!s.ok) return [paragraph(`Statuses of the class could not be compared: ${s.problem}.`)];
  const rows = s.rows.map((r) => [r.status, String(r.before), String(r.after)] as Cell[]);
  const killed = s.rows.find((r) => r.status === "KILLED");
  return [
    paragraph(`${s.mutationsCompared} mutations of the class are in the certificate's archived baseline; the "after" column is each one's status in the archived verification PIT report.`),
    paragraph(`Mutation score of the class (killed / total): before ${scoreText(killed?.before ?? 0, s.mutationsCompared)}, after ${scoreText(killed?.after ?? 0, s.mutationsCompared)}.`),
    table("Mutation statuses of the class, before and after", ["Status", "Before", "After"], rows),
  ];
}

function assertionRow(a: CertificateAssertion): Cell[] {
  return [String(a.line), code(clip(a.code, 160)), code(clip(a.expected, 100)), a.disposition, clip(a.explanation, 300)];
}

function auditBlocks(featured: FeaturedCase): Block[] {
  const audit = featured.certificate.file.body.audit;
  return [
    paragraph(`Overall ${audit.overall}, judged by ${audit.model} (${audit.label}: a model's opinion, not a machine check).`),
    table("The Auditor's dispositions", ["Test line", "Assertion", "Expected", "Disposition", "Explanation"], featured.assertions.map(assertionRow)),
  ];
}

function testList(label: string, tests: readonly string[]): Block[] {
  if (tests.length === 0) return [paragraph(`${label}: the certificate names none.`)];
  return [paragraph(`${label}:`), { kind: "list", items: tests.map((t) => code(testLabel(t))) }];
}

function testBlocks(featured: FeaturedCase): Block[] {
  return [...testList(`Kills the ${featured.mutations.length} claimed`, featured.killingTests), ...testList(`Kills the ${featured.additional.length} additional`, featured.additionalKillingTests)];
}

const MUTATION_HEAD = ["Line", "Mutator", "Change", "Before", "After"];

/** Claimed and additional kills apart, each with its own count; a zero is shown as 0. */
function killBlocks(featured: FeaturedCase): Block[] {
  const claimed = featured.mutations;
  const additional = featured.additional;
  return [
    table(`Claimed mutations (${claimed.length}): the cluster's, newly killed by this test`, MUTATION_HEAD, claimed.map(mutationRow)),
    additional.length === 0
      ? paragraph("Additional kills (0): this test kills no other survivor of the class.")
      : table(`Additional kills (${additional.length}): other survivors of the class this test also kills`, MUTATION_HEAD, additional.map(mutationRow)),
  ];
}

function stateText(ctx: BuildContext, cert: StateCertificate): string {
  const status = ctx.data.certificateIndex.byId.get(cert.file.certificate_id);
  if (status?.state === "superseded") return ` (superseded${status.supersededBy === null ? "" : ` by ${status.supersededBy.slice(0, 12)}`}; ${cert.file.provisional ? "provisional" : "final"} when issued).`;
  return cert.file.provisional ? " (provisional: no passing SonarQube result for the final commit is recorded)." : " (final).";
}

/** A short "Featured case" section, or null when the state has no certificate to feature. */
export function featuredSection(ctx: BuildContext): Section | null {
  const featured = ctx.data.featured;
  if (featured === null) return null;
  const cert = featured.certificate;
  const body = cert.file.body;
  const blocks: Block[] = [
    paragraph([
      `Class ${body.cluster.className}, method ${featured.method}. Certificate `,
      ...certificateLink(ctx, cert, 16),
      stateText(ctx, cert),
    ]),
    { kind: "heading", text: "Mutated lines" },
    paragraph(`${killCountText(cert)} kills.`),
    ...killBlocks(featured),
    { kind: "heading", text: "The class before and after" },
    ...statusBlocks(featured),
    { kind: "heading", text: "Killing test" },
    ...testBlocks(featured),
    { kind: "heading", text: "Auditor" },
    ...auditBlocks(featured),
    { kind: "heading", text: "Replay" },
    paragraph(replayCell(ctx, cert)),
  ];
  return { id: "featured-case", title: "Featured case", blocks: [{ kind: "box", title: `${ctx.lookup.className(body.cluster.className)}#${featured.method}`, blocks }] };
}
