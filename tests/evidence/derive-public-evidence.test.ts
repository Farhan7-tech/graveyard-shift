import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paragraph, type GazetteDocument } from "../../src/gazette/doc.js";
import { renderHtml } from "../../src/gazette/render-html.js";
import { DeriveError, deriveEvidence, isReversible, type DeriveOptions, type DeriveRecord, type Difference } from "../../scripts/lib/derive-public-evidence.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

const NOW = (): Date => new Date("2026-06-01T08:00:00.000Z");
const LABEL = "gazette-v1.html";
const doc: GazetteDocument = {
  campaign: "camp-1",
  dateUtc: "2026-05-01",
  printedUtc: "2026-05-03",
  generatedAt: "2026-05-01T00:00:00.000Z",
  sections: [{ id: "one", title: "One", blocks: [paragraph("Hello")] }],
};

let root: string;

beforeEach(() => {
  root = makeTempDir("derive");
});
afterEach(() => removeDir(root));

const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const path = (name: string): string => join(root, name);

/** A page as an older edition wrote it: the CSP allows 'unsafe-inline'. */
function archivedPage(): string {
  const html = renderHtml(doc);
  const old = html.replace(/style-src '[^']*'/, "style-src 'unsafe-inline'");
  expect(old).not.toBe(html);
  return old;
}

function options(kind: DeriveOptions["kind"], extra: Partial<DeriveOptions> = {}): DeriveOptions {
  return { kind, inPath: path("in.txt"), outPath: path("out.txt"), recordPath: path("record.json"), originalLabel: LABEL, now: NOW, ...extra };
}

function readRecord(): DeriveRecord {
  return JSON.parse(readFileSync(path("record.json"), "utf8")) as DeriveRecord;
}

describe("derive-public-evidence csp-hash", () => {
  it("replaces only the CSP token, adds the comment and the banner, and records every difference", () => {
    const original = archivedPage();
    writeFileSync(path("in.txt"), original);
    const record = deriveEvidence(options("csp-hash"));

    const originalBytes = readFileSync(path("in.txt"));
    expect(sha(originalBytes)).toBe(sha(original));
    const out = readFileSync(path("out.txt"), "utf8");
    // The corrected page's CSP is exactly the one the current renderer writes.
    const current = renderHtml(doc);
    const cspOf = (html: string): string => /<meta http-equiv="Content-Security-Policy"[^>]*>/.exec(html)?.[0] ?? "";
    expect(cspOf(out)).toBe(cspOf(current));
    expect(cspOf(out)).not.toContain("unsafe-inline");

    const lines = out.split("\n");
    const metaIndex = lines.findIndex((l) => l.startsWith("<meta http-equiv=\"Content-Security-Policy\""));
    expect(lines[metaIndex + 1]).toBe(
      `<!-- original ${LABEL}; original sha256 ${sha(original)}; derivedAt 2026-06-01T08:00:00.000Z; tool scripts/derive-public-evidence.ts; kind csp-hash -->`,
    );
    const bodyIndex = lines.indexOf("<body>");
    expect(lines[bodyIndex + 1]).toBe(
      `<p>SECURITY-CORRECTED DERIVATIVE of ${LABEL}. Only the Content-Security-Policy changed ('unsafe-inline' replaced by the stylesheet's sha256 hash), plus this banner and the provenance comment. Original sha256: ${sha(original)}, held privately.</p>`,
    );
    expect(lines[bodyIndex + 1]).not.toContain("style=");
    // Everything else is the original, line for line.
    expect(lines.length).toBe(original.split("\n").length + 2);

    expect(record).toEqual(readRecord());
    expect(record).toMatchObject({
      kind: "csp-hash",
      originalLabel: LABEL,
      originalSha256: sha(original),
      originalBytes: Buffer.byteLength(original),
      derivativeSha256: sha(out),
      derivativeBytes: Buffer.byteLength(out),
      derivedAt: "2026-06-01T08:00:00.000Z",
      tool: "scripts/derive-public-evidence.ts",
      reversibleToOriginal: true,
    });
    expect(record.differences.map((d) => d.type)).toEqual(["replaced-span", "inserted-line", "inserted-line"]);
    expect(record.differences[0]).toMatchObject({ originalLine: metaIndex + 1, derivativeLine: metaIndex + 1, before: "'unsafe-inline'" });
    expect(record.differences[1]).toMatchObject({ afterOriginalLine: metaIndex + 1, derivativeLine: metaIndex + 2, text: lines[metaIndex + 1] });
    expect(record.differences[2]).toMatchObject({ afterOriginalLine: bodyIndex, derivativeLine: bodyIndex + 2, text: lines[bodyIndex + 1] });
  });

  it("never embeds the derivative's own hash", () => {
    writeFileSync(path("in.txt"), archivedPage());
    const record = deriveEvidence(options("csp-hash"));
    expect(readFileSync(path("out.txt"), "utf8")).not.toContain(record.derivativeSha256);
  });

  it("refuses a page whose stylesheet is not exactly one <style> element, or that has no unsafe-inline", () => {
    const page = archivedPage();
    writeFileSync(path("in.txt"), page.replace("</head>", "<style>b{}</style>\n</head>"));
    expect(() => deriveEvidence(options("csp-hash"))).toThrow(DeriveError);
    writeFileSync(path("in.txt"), renderHtml(doc));
    expect(() => deriveEvidence(options("csp-hash"))).toThrow(/exactly once/);
    expect(existsSync(path("out.txt"))).toBe(false);
    expect(existsSync(path("record.json"))).toBe(false);
  });
});

describe("derive-public-evidence redact-email", () => {
  const diff = [
    "diff --git a/A.java b/A.java",
    "--- a/A.java",
    "+++ b/A.java",
    "@@ -1,2 +1,2 @@",
    "-// by Jane Doe <jane.doe@example.org> and bob@example.com, again bob@example.com",
    "+// by <someone>",
    " plain line",
    "",
  ].join("\n");

  it("redacts every address, prepends # provenance lines, and the record does not repeat the addresses", () => {
    writeFileSync(path("in.txt"), diff);
    const record = deriveEvidence(options("redact-email"));

    const out = readFileSync(path("out.txt"), "utf8");
    expect(out).not.toMatch(/@example\.(org|com)/);
    const lines = out.split("\n");
    expect(lines.slice(0, 6).every((l) => l.startsWith("# "))).toBe(true);
    expect(lines[0]).toContain(`label: ${LABEL}`);
    expect(lines[0]).toContain("3 e-mail addresses");
    expect(lines[1]).toBe(`# original sha256: ${sha(diff)}`);
    expect(lines[2]).toBe("# derivedAt: 2026-06-01T08:00:00.000Z");
    expect(lines[3]).toBe("# tool: scripts/derive-public-evidence.ts");
    expect(lines[4]).toBe("# kind: redact-email");
    expect(lines[5]).toBe("# redactions: 3");
    expect(lines[6]).toBe("diff --git a/A.java b/A.java");
    expect(lines[10]).toBe("-// by Jane Doe <<redacted-email>> and <redacted-email>, again <redacted-email>");

    const spans = record.differences.filter((d) => d.type === "replaced-span");
    expect(spans).toHaveLength(3);
    expect(spans[0]).toMatchObject({ originalLine: 5, derivativeLine: 11, after: "<redacted-email>", beforeSha256: sha("jane.doe@example.org") });
    expect(JSON.stringify(record)).not.toMatch(/@example\.(org|com)/);
    expect(record.differences.filter((d) => d.type === "inserted-line")).toHaveLength(6);
    expect(record).toMatchObject({ originalSha256: sha(diff), derivativeSha256: sha(out), derivativeBytes: Buffer.byteLength(out), reversibleToOriginal: true });
    expect(out).not.toContain(record.derivativeSha256);
  });

  it("refuses a file with no address", () => {
    writeFileSync(path("in.txt"), "diff --git a/A b/A\n");
    expect(() => deriveEvidence(options("redact-email"))).toThrow(/nothing to redact/);
    expect(existsSync(path("out.txt"))).toBe(false);
  });
});

describe("derive-public-evidence safety", () => {
  it("refuses to overwrite --out or --record, and leaves them and the input untouched", () => {
    const original = archivedPage();
    writeFileSync(path("in.txt"), original);
    writeFileSync(path("out.txt"), "mine");
    expect(() => deriveEvidence(options("csp-hash"))).toThrow(/already exists/);
    expect(readFileSync(path("out.txt"), "utf8")).toBe("mine");
    expect(existsSync(path("record.json"))).toBe(false);

    writeFileSync(path("record.json"), "keep");
    expect(() => deriveEvidence(options("csp-hash", { outPath: path("other.txt") }))).toThrow(/already exists/);
    expect(readFileSync(path("record.json"), "utf8")).toBe("keep");
    expect(existsSync(path("other.txt"))).toBe(false);
    expect(readFileSync(path("in.txt"), "utf8")).toBe(original);
    expect(() => deriveEvidence(options("csp-hash", { outPath: path("in.txt"), recordPath: path("r2.json") }))).toThrow(/three different files/);
  });

  it("fails the reversibility check, and keeps no output, when an unrelated byte differs", () => {
    const original = archivedPage();
    writeFileSync(path("in.txt"), original);
    const corrupting = (target: string, bytes: Buffer): void => {
      const changed = Buffer.from(bytes);
      const at = changed.indexOf("Hello");
      changed[at] = "J".charCodeAt(0);
      writeFileSync(target, changed, { flag: "wx" });
    };
    expect(() => deriveEvidence(options("csp-hash", { writeDerivative: corrupting }))).toThrow(/REVERSIBILITY CHECK/);
    expect(existsSync(path("out.txt"))).toBe(false);
    expect(existsSync(path("record.json"))).toBe(false);
    expect(readFileSync(path("in.txt"), "utf8")).toBe(original);
  });

  it("isReversible is true for the real derivative and false for a different original or a moved difference", () => {
    const original = Buffer.from("a x@y.io b\nsecond\n");
    const derivative = Buffer.from("# note\na <redacted-email> b\nsecond\n");
    const differences: Difference[] = [
      { type: "inserted-line", afterOriginalLine: 0, derivativeLine: 1, text: "# note" },
      { type: "replaced-span", originalLine: 1, derivativeLine: 2, column: 2, before: "x@y.io", after: "<redacted-email>" },
    ];
    expect(isReversible(original, derivative, differences)).toBe(true);
    expect(isReversible(Buffer.from("a x@y.io c\nsecond\n"), derivative, differences)).toBe(false);
    expect(isReversible(original, Buffer.from("# note\na <redacted-email> b\nsecona\n"), differences)).toBe(false);
    expect(isReversible(original, derivative, [differences[0] as Difference, { ...(differences[1] as Difference), column: 3 } as Difference])).toBe(false);
  });
});
