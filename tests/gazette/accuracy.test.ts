import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderGazette } from "../../src/gazette/generate.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { CAMPAIGN, extraRef, GATEKEEPER_SUMMARY, populate, StateBuilder, twoRuns, type LogEvent } from "./fixture.js";
import { CLAIMED_MUTATION, REMAINING_MUTATION } from "../certificate/fixture.js";

const NOW = (): Date => new Date("2026-05-02T07:30:00.000Z");
const TEST_PATH = "src/test/java/org/example/CalcGraveyardTest.java";

let root: string;
let stateDir: string;

beforeEach(() => {
  root = makeTempDir("gazette-accuracy");
  stateDir = join(root, "state");
});

afterEach(() => {
  removeDir(root);
});

function build(make: (b: StateBuilder) => void): void {
  const b = new StateBuilder(stateDir);
  try {
    make(b);
  } finally {
    b.close();
  }
}

function render(gatekeeperSummary?: string): { html: string; markdown: string } {
  return renderGazette({ stateDir, stateName: "state", now: NOW, ...(gatekeeperSummary === undefined ? {} : { gatekeeperSummary }) });
}

/** The first line of the Markdown that starts with `prefix`. */
function line(markdown: string, prefix: string): string {
  return markdown.split("\n").find((l) => l.startsWith(prefix)) ?? "";
}

function summaryOf(...certificates: readonly { readonly id: string; readonly current: boolean; readonly supersedes: string | null }[]): unknown {
  return { ...GATEKEEPER_SUMMARY, classes: [{ ...GATEKEEPER_SUMMARY.classes[0], certificates }] };
}

/** One accepted item whose certificate was reissued at a later head: original in `<item>`, reissue in `<item>-cccccccc`. */
function reissued(b: StateBuilder, summary: boolean): { original: string; reissue: string } {
  b.registerCluster("cluster-1", [CLAIMED_MUTATION, REMAINING_MUTATION]);
  b.store.markKilled(CAMPAIGN, CLAIMED_MUTATION.key, "wi_accepted", "t", "b".repeat(40));
  b.recordItem({ itemId: "wi_accepted", clusterId: "cluster-1", disposition: "accepted", commit: "b".repeat(40) });
  b.addAccepted("wi_accepted", TEST_PATH);
  const original = b.writeCertificateFor("wi_accepted");
  const reissue = b.writeCertificateFor("wi_accepted", { dir: "wi_accepted-cccccccc", commit: "c".repeat(40), additional: true, final: true });
  if (summary) b.writeGatekeeper(summaryOf({ id: reissue, current: true, supersedes: original }, { id: original, current: false, supersedes: null }));
  return { original, reissue };
}

describe("counts", () => {
  it("shows accepted changes and distinct test files apart: two changes to one test path are 2 changes in 1 file", () => {
    build((b) => {
      b.registerCluster("cluster-1", [extraRef(1)]);
      b.registerCluster("cluster-2", [extraRef(2)]);
      b.recordItem({ itemId: "wi_one", clusterId: "cluster-1", disposition: "accepted" });
      b.recordItem({ itemId: "wi_two", clusterId: "cluster-2", disposition: "accepted" });
      b.addAccepted("wi_one", TEST_PATH);
      b.addAccepted("wi_two", TEST_PATH);
    });
    const { markdown, html } = render();
    expect(markdown).toContain("| Accepted changes | 2 |");
    expect(markdown).toContain("| Distinct test files | 1 |");
    expect(line(markdown, "- **Accepted changes:**")).toContain("2 in 1 distinct test file");
    expect(markdown).not.toContain("test files committed");
    expect(html).toContain("2 in 1 distinct test file");
  });

  it("renders zero counts as 0, never blank or missing", () => {
    build(() => undefined);
    const { markdown } = render();
    expect(markdown).toContain("| Accepted changes | 0 |");
    expect(markdown).toContain("| Distinct test files | 0 |");
    expect(markdown).toContain("| Distinct verified mutations | 0 |");
    expect(line(markdown, "- **Accepted changes:**")).toBe("- **Accepted changes:** 0 in 0 distinct test files");
    expect(line(markdown, "- **Verified kills:**")).toContain("0 distinct mutations");
    expect(line(markdown, "- **Draft PRs opened:**")).toContain("0");
  });

  it("counts blocked classes and draft PRs, zero included", () => {
    build((b) => {
      populate(b);
      b.writeGatekeeper(GATEKEEPER_SUMMARY);
    });
    const { markdown } = render();
    expect(line(markdown, "- **Blocked classes:**")).toBe("- **Blocked classes:** 0");
    expect(line(markdown, "- **Draft PRs opened:**")).toBe("- **Draft PRs opened:** 1");
    expect(line(markdown, "- **Classes passing the gate:**")).toBe("- **Classes passing the gate:** 1 of 1 class");
  });

  it("counts each mutation once across current certificates and splits certified from provisional", () => {
    build((b) => {
      b.registerCluster("cluster-1", [CLAIMED_MUTATION, REMAINING_MUTATION]);
      b.registerCluster("cluster-2", [CLAIMED_MUTATION]);
      for (const id of ["wi_final", "wi_provisional"]) {
        b.recordItem({ itemId: id, clusterId: id === "wi_final" ? "cluster-1" : "cluster-2", disposition: "accepted" });
        b.addAccepted(id, TEST_PATH);
      }
      // Both certificates kill the same claimed mutation; the provisional one also kills one more.
      b.writeCertificateFor("wi_final", { final: true });
      b.writeCertificateFor("wi_provisional", { additional: true });
    });
    const { markdown } = render();
    expect(markdown).toContain("| Distinct verified mutations | 2 |");
    expect(markdown).toContain("| Verified and externally certified | 1 |");
    expect(markdown).toContain("| Verified, provisional only | 1 |");
    expect(line(markdown, "- **Verified kills:**")).toBe("- **Verified kills:** 2 distinct mutations newly killed: 1 certified by final certificates, 1 by provisional certificates only");
  });
});

describe("certificates found by full id", () => {
  it("links a reissued certificate and its superseded predecessor by their own directories, from the summary", () => {
    let ids = { original: "", reissue: "" };
    build((b) => {
      ids = reissued(b, true);
    });
    const { markdown } = render();
    const re12 = ids.reissue.slice(0, 12);
    const old12 = ids.original.slice(0, 12);
    // The item's obituary points at the reissued certificate and calls it final.
    expect(markdown).toContain(`[certificate ${re12}](certificates/wi_accepted-cccccccc/certificate.md) (final; 1 claimed + 1 additional kills)`);
    // Current table: the reissue is final. Superseded table: the original is labelled and linked to its own directory.
    expect(markdown).toContain(`| [${ids.reissue.slice(0, 16)}](certificates/wi_accepted-cccccccc/certificate.md) | final | 1 | 1 |`);
    expect(markdown).toContain(`| [${ids.original.slice(0, 16)}](certificates/wi_accepted/certificate.md) | superseded by ${re12} | 1 | 0 |`);
    expect(markdown).toContain("Current certificates and how to replay them");
    expect(markdown).toContain("Superseded certificates (kept, no longer current)");
    expect(markdown).toContain(`\`${old12}\`, provisional, superseded by ${re12}`);
    expect(markdown).toContain(`\`${re12}\`, final, supersedes ${old12}`);
    // The kills come from the current certificate only: 1 claimed + 1 additional, all certified.
    expect(markdown).toContain("| Distinct verified mutations | 2 |");
    expect(markdown).toContain("| Verified and externally certified | 2 |");
    expect(markdown).toContain("| Verified, provisional only | 0 |");
    // The featured case is the current certificate, not the first directory by name.
    expect(markdown).toContain(`Certificate [${ids.reissue.slice(0, 16)}](certificates/wi_accepted-cccccccc/certificate.md) (final).`);
  });

  it("decides from the certificate files alone when there is no summary", () => {
    let ids = { original: "", reissue: "" };
    build((b) => {
      ids = reissued(b, false);
    });
    const { markdown } = render();
    expect(markdown).toContain(`| [${ids.reissue.slice(0, 16)}](certificates/wi_accepted-cccccccc/certificate.md) | final |`);
    expect(markdown).toContain(`| [${ids.original.slice(0, 16)}](certificates/wi_accepted/certificate.md) | superseded by ${ids.reissue.slice(0, 12)} |`);
  });

  it("points every certificate link of the HTML at a path that exists", () => {
    build((b) => {
      reissued(b, true);
    });
    const { html } = render();
    const hrefs = [...html.matchAll(/href="(certificates\/[^"]+)"/g)].map((m) => m[1] ?? "");
    expect(hrefs.length).toBeGreaterThanOrEqual(4);
    expect(new Set(hrefs)).toEqual(new Set(["certificates/wi_accepted/certificate.md", "certificates/wi_accepted-cccccccc/certificate.md"]));
    for (const href of hrefs) expect(existsSync(join(stateDir, ...href.split("/")))).toBe(true);
  });

  it("shows claimed kills and additional kills as separate numbers and lists", () => {
    build((b) => {
      b.registerCluster("cluster-1", [CLAIMED_MUTATION, REMAINING_MUTATION]);
      b.recordItem({ itemId: "wi_accepted", clusterId: "cluster-1", disposition: "accepted" });
      b.addAccepted("wi_accepted", TEST_PATH);
      b.writeCertificateFor("wi_accepted", { additional: true });
    });
    const { markdown } = render();
    expect(markdown).toContain("1 claimed + 1 additional kills.");
    expect(markdown).toContain("Claimed mutations (1)");
    expect(markdown).toContain("Additional kills (1)");
    expect(markdown).toContain("negated conditional in the other method");
    expect(markdown).toContain("Kills the 1 claimed:");
    expect(markdown).toContain("Kills the 1 additional:");
    expect(markdown).toContain("| Cluster | Certificate | Status | Claimed kills | Additional kills |");
    expect(markdown).toMatch(/\| provisional \| 1 \| 1 \|/);
  });

  it("says 0 additional kills when the certificate has none", () => {
    build((b) => {
      populate(b);
    });
    const { markdown } = render();
    expect(markdown).toContain("Additional kills (0)");
    expect(markdown).toMatch(/\| provisional \| 1 \| 0 \|/);
  });
});

describe("classes that share a simple name", () => {
  it("keeps both apart by their full names in the cluster labels, the gate table and the actions", () => {
    build((b) => {
      b.registerCluster("cluster-a", [{ ...extraRef(2), className: "org.a.Calc" }]);
      b.registerCluster("cluster-b", [{ ...extraRef(3), className: "org.b.Calc" }]);
      b.recordItem({ itemId: "wi_a", clusterId: "cluster-a", disposition: "held_unsupported", className: "org.a.Calc", reasons: ["a"] });
      b.recordItem({ itemId: "wi_b", clusterId: "cluster-b", disposition: "held_unsupported", className: "org.b.Calc", reasons: ["b"] });
      const entry = { ...GATEKEEPER_SUMMARY.classes[0], class: "Calc", certificates: [] };
      b.writeGatekeeper({ ...GATEKEEPER_SUMMARY, classes: [{ ...entry, className: "org.a.Calc" }, { ...entry, className: "org.b.Calc", blocker: "ref conflict", pr: null }] });
    });
    const { markdown } = render();
    expect(markdown).toContain("org.a.Calc#isNegative");
    expect(markdown).toContain("org.b.Calc#isNegative");
    expect(markdown).toContain("| org.a.Calc |");
    expect(markdown).toContain("| org.b.Calc |");
    expect(markdown).toContain("Blocker** for org.b.Calc: ref conflict");
  });
});

describe("the front page", () => {
  it("keeps an At a glance box, before the review decision, with no table, in HTML and Markdown", () => {
    build((b) => {
      const made = populate(b);
      b.writeLog(twoRuns(made.parkedItem));
      b.writeGatekeeper(GATEKEEPER_SUMMARY);
    });
    const { html, markdown } = render();
    expect(markdown.indexOf("## At a glance")).toBeGreaterThan(0);
    expect(markdown.indexOf("## At a glance")).toBeLessThan(markdown.indexOf("## Review decision"));
    const box = html.slice(html.indexOf('<section id="at-a-glance"'), html.indexOf('<section id="review-decision"'));
    expect(box).toContain("At a glance");
    expect(box).toContain("Verified kills");
    expect(box).toContain("Crew duration");
    expect(box).toContain("Total elapsed");
    expect(box).toContain("Campaign ledger cost");
    expect(box).toContain("Writer: Tirion local estimates; Triager and Auditor: provider-reported");
    expect(box).not.toContain("<table");
    expect(box).toContain('href="#action-list"');
    expect(html).toContain('<section id="action-list"');
    for (const label of ["Verified kills", "Accepted changes", "Classes passing the gate", "Draft PRs opened", "Blocked classes", "Crew duration", "Total elapsed", "Campaign ledger cost"]) {
      expect(markdown).toContain(`- **${label}:**`);
    }
    expect(markdown).toContain("- **Campaign ledger cost:** $1.00 (Writer: Tirion local estimates; Triager and Auditor: provider-reported)");
    expect(markdown).not.toContain("Total charged");
  });

  it("still shows a crash recovery and measures the crew run apart from the Gatekeeper phase", () => {
    build((b) => {
      const made = populate(b);
      const runs = twoRuns(made.parkedItem);
      const gatekeeper: readonly LogEvent[] = [
        { at: "2026-05-01T13:00:00.000Z", event: "campaign.started", fields: { pid: 3 } },
        { at: "2026-05-01T13:00:01.000Z", event: "item.started", fields: { key: "gatekeeper:org.example.Calc" }, item: "gk_calc" },
        { at: "2026-05-01T14:30:00.000Z", event: "campaign.finished", fields: { counts: {} } },
      ];
      b.writeLog([...runs, { runId: "run_c", events: gatekeeper }]);
      b.writeGatekeeper(GATEKEEPER_SUMMARY);
    });
    const { markdown } = render();
    expect(line(markdown, "- **Crew duration:**")).toContain("2 h 00 min 00 s");
    expect(line(markdown, "- **Total elapsed:**")).toContain("4 h 30 min 00 s");
    expect(markdown).toContain("**Crash recoveries:** 1");
    expect(markdown).toContain("**Phase transitions:** 1");
    expect(markdown).toContain("| crash recoveries | 1 |");
  });

  it("lists the blockers and at most five other actions at the top and every action in the full list", () => {
    build((b) => {
      b.registerCluster("cluster-1", [extraRef(2)]);
      const entry = { ...GATEKEEPER_SUMMARY.classes[0], certificates: [] };
      const classes: Record<string, unknown>[] = Array.from({ length: 7 }, (_, i) => ({ ...entry, class: `C${i}`, pr: { number: 10 + i, url: `https://github.com/example/calc/pull/${10 + i}` } }));
      classes.push({ ...entry, class: "Stuck", blocker: "ref conflict", pr: { number: 99, url: "https://github.com/example/calc/pull/99" }, sonar: { status: "OK", analysisDate: null, url: "https://sonar.example/x" } });
      b.writeGatekeeper({ ...GATEKEEPER_SUMMARY, classes });
    });
    const { markdown } = render();
    const decision = markdown.slice(markdown.indexOf("## Review decision"), markdown.indexOf("## Summary"));
    expect(decision).toContain("Human review needed: 9 actions.");
    expect(decision).toContain("Blocker** for Stuck");
    expect(decision.match(/- Review /g)).toHaveLength(5);
    expect(decision).toContain("3 more actions in the [full action list](#full-action-list)");
    const full = markdown.slice(markdown.indexOf("## Full action list"), markdown.indexOf("## Incident report"));
    expect(full.match(/^- /gm)).toHaveLength(9);
    expect(markdown.indexOf("## Full action list")).toBeGreaterThan(markdown.indexOf("## Gate and pull requests"));
  });

  it("says which figures come from a corrected summary, and leaves the original edition's text alone without the option", () => {
    build((b) => {
      populate(b);
      b.writeGatekeeper(GATEKEEPER_SUMMARY);
      mkdirSync(join(stateDir, "gatekeeper"), { recursive: true });
      writeFileSync(
        join(stateDir, "gatekeeper", "summary-corrected.json"),
        JSON.stringify({ ...GATEKEEPER_SUMMARY, derived: true, derivedAt: "2026-05-02T00:00:00.000Z", derivedFrom: { summary: { path: "gatekeeper/summary.json" }, runLog: { path: "run.jsonl" } } }),
      );
    });
    const original = render();
    expect(original.markdown).not.toContain("corrected summary");
    expect(original.markdown).not.toContain("CORRECTED EDITION");
    expect(original.markdown).toContain("come from the Gatekeeper's own summary");
    const corrected = render("gatekeeper/summary-corrected.json");
    const box = corrected.markdown.slice(corrected.markdown.indexOf("## At a glance"), corrected.markdown.indexOf("## Review decision"));
    expect(box).toContain("come from the corrected summary gatekeeper/summary-corrected.json");
    expect(box).toContain("The original edition is unchanged");
    expect(corrected.html).toContain("CORRECTED EDITION");
  });
});
