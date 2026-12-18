/** The "Featured case" box, rendered only from one certificate's own data and archived files. */
import type { CertificateAssertion, CertificateMutation } from "../certificate/certificate.js";
import type { FeaturedCase } from "./certificates.js";
import { code, link, paragraph, table, type Block, type Cell, type Section } from "./doc.js";
import { clip, lastSegment, testLabel } from "./format.js";
import type { BuildContext } from "./front.js";
import { certificateHref, verifyCommand } from "./themed.js";

function mutationRow(m: CertificateMutation): Cell[] {
  return [String(m.line), lastSegment(m.mutator), clip(m.description, 160), m.before, m.after];
}

function statusBlocks(featured: FeaturedCase): Block[] {
  const s = featured.statuses;
  if (!s.ok) return [paragraph(`Statuses of the class could not be compared: ${s.problem}.`)];
  const rows = s.rows.map((r) => [r.status, String(r.before), String(r.after)] as Cell[]);
  return [
    paragraph(`${s.mutationsCompared} mutations of the class are in the certificate's archived baseline; the "after" column is each one's status in the archived verification PIT report.`),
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

function testBlocks(featured: FeaturedCase): Block[] {
  if (featured.killingTests.length === 0) return [paragraph("The certificate names no killing test.")];
  return [{ kind: "list", items: featured.killingTests.map((t) => code(testLabel(t))) }];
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
      link(cert.file.certificate_id.slice(0, 16), certificateHref(ctx, cert)),
      cert.file.provisional ? " (provisional: no passing SonarQube result for the final commit is recorded)." : " (final).",
    ]),
    { kind: "heading", text: "Mutated lines" },
    table("Mutations this test kills", ["Line", "Mutator", "Change", "Before", "After"], featured.mutations.map(mutationRow)),
    { kind: "heading", text: "The class before and after" },
    ...statusBlocks(featured),
    { kind: "heading", text: "Killing test" },
    ...testBlocks(featured),
    { kind: "heading", text: "Auditor" },
    ...auditBlocks(featured),
    { kind: "heading", text: "Replay" },
    paragraph([code(verifyCommand(ctx.data.stateName, cert))]),
  ];
  return { id: "featured-case", title: "Featured case", blocks: [{ kind: "box", title: `${lastSegment(body.cluster.className)}#${featured.method}`, blocks }] };
}
