import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GazetteError } from "../../src/gazette/certificates.js";
import { generateGazette, renderGazette } from "../../src/gazette/generate.js";
import { PRIVATE_ARCHIVE_NOTE } from "../../src/gazette/publish.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { GATEKEEPER_SUMMARY, populate, StateBuilder, twoRuns } from "./fixture.js";

const NOW = (): Date => new Date("2026-05-02T07:30:00.000Z");
const STATE = "state";

let root: string;
let stateDir: string;
let repoRoot: string;
let outDir: string;
let manifestFile: string;
let ids: { present: string; absentA: string; absentB: string };

beforeEach(() => {
  root = makeTempDir("gazette-publish");
  stateDir = join(root, STATE);
  repoRoot = join(root, "repo");
  outDir = join(repoRoot, "docs", "gazette");
  manifestFile = join(repoRoot, "runs", "camp", "certificates.manifest.json");
  const b = new StateBuilder(stateDir);
  try {
    const made = populate(b);
    b.writeLog(twoRuns(made.parkedItem));
    b.writeGatekeeper(GATEKEEPER_SUMMARY);
    ids = { present: made.certificateId, absentA: b.writeCertificateFor("wi_held"), absentB: b.writeCertificateFor("wi_bug") };
  } finally {
    b.close();
  }
  // The repository holds the complete copy of one certificate only.
  cpSync(join(stateDir, "certificates", "wi_accepted"), join(repoRoot, "certificates", STATE, "wi_accepted"), { recursive: true });
  writeManifest([ids.present, ids.absentA, ids.absentB]);
});

afterEach(() => {
  removeDir(root);
});

function writeManifest(certificateIds: readonly string[]): void {
  mkdirSync(join(repoRoot, "runs", "camp"), { recursive: true });
  writeFileSync(manifestFile, JSON.stringify(certificateIds.map((certificate_id, i) => ({ dir: `wi_${i}`, certificate_id }))));
}

function published(): { html: string; markdown: string } {
  return renderGazette({ stateDir, stateName: STATE, now: NOW, outDir, publish: { repoRoot, manifestFile } });
}

/** Every relative link target of the Markdown page, resolved from the publish directory. */
function relativeTargets(markdown: string): string[] {
  const targets = [...markdown.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] ?? "");
  return targets.filter((t) => !t.startsWith("#") && !/^[a-z]+:/i.test(t)).map((t) => resolve(outDir, ...t.split("/").map(decodeURIComponent)));
}

describe("the published edition", () => {
  it("links what the repository holds and points the rest to the manifest", () => {
    const { markdown, html } = published();
    const targets = relativeTargets(markdown);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(existsSync(target), target).toBe(true);
    expect(targets).toContain(join(repoRoot, "certificates", STATE, "wi_accepted", "certificate.md"));
    expect(targets).toContain(manifestFile);
    // The two absent certificates are named by their full id, with the note, in the certificate table.
    for (const id of [ids.absentA, ids.absentB]) {
      expect(markdown).toContain(`[${id}](../../runs/camp/certificates.manifest.json)`);
      expect(html).toContain(`<a href="../../runs/camp/certificates.manifest.json">${id}</a>`);
    }
    expect(markdown).toContain(PRIVATE_ARCHIVE_NOTE);
    expect(targets.some((t) => t.includes("wi_held") || t.includes("wi_bug"))).toBe(false);
  });

  it("prints a replay command for the certificate the repository holds only", () => {
    const { markdown } = published();
    expect(markdown).toContain(`npx tsx scripts/verify-certificate.ts ${STATE}/wi_accepted --expect-id ${ids.present}`);
    expect(markdown).not.toContain("verify-certificate.ts state/wi_held");
    expect(markdown).not.toContain("verify-certificate.ts state/wi_bug");
    expect(markdown).not.toContain("state/certificates/");
    expect(markdown.match(/verify-certificate\.ts/g)?.length).toBeGreaterThan(0);
    for (const line of markdown.split("\n").filter((l) => l.includes("verify-certificate.ts"))) expect(line).toContain(ids.present);
  });

  it("says on the front page how many certificates are published in full", () => {
    const { markdown } = published();
    expect(markdown).toContain("1 certificate of 3 is published in full and can be replayed from this repository; the other 2 are listed by hash in the [manifest](../../runs/camp/certificates.manifest.json).");
  });

  it("writes the pages into the publish directory", () => {
    const written = generateGazette({ stateDir, stateName: STATE, now: NOW, outDir, publish: { repoRoot, manifestFile } });
    expect(written.html).toBe(join(outDir, "gazette.html"));
    expect(readFileSync(written.markdown, "utf8")).toContain(PRIVATE_ARCHIVE_NOTE);
    expect(existsSync(join(stateDir, "gazette.md"))).toBe(false);
  });

  it("is an error when a certificate's id is not in the manifest", () => {
    writeManifest([ids.present, ids.absentA]);
    expect(() => published()).toThrow(GazetteError);
    expect(() => published()).toThrow(ids.absentB);
  });

  it("does not take a repository copy with another id for the certificate", () => {
    const copy = join(repoRoot, "certificates", STATE, "wi_accepted", "certificate.json");
    writeFileSync(copy, readFileSync(copy, "utf8").replace(ids.present, "0".repeat(64)));
    const { markdown } = published();
    expect(markdown).not.toContain("--expect-id");
    expect(markdown).toContain(`[${ids.present}](../../runs/camp/certificates.manifest.json)`);
  });
});

describe("the default edition", () => {
  it("keeps its links and replay commands", () => {
    const { markdown } = renderGazette({ stateDir, stateName: STATE, now: NOW });
    expect(markdown).toContain("`npx tsx scripts/verify-certificate.ts state/certificates/wi_accepted`");
    expect(markdown).toContain("](certificates/wi_accepted/certificate.md)");
    expect(markdown).not.toContain("--expect-id");
    expect(markdown).not.toContain(PRIVATE_ARCHIVE_NOTE);
    expect(markdown).not.toContain("published in full");
  });
});
