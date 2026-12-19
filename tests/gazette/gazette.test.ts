import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateGazette, renderGazette } from "../../src/gazette/generate.js";
import { GazetteError } from "../../src/gazette/certificates.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { CAMPAIGN, GATEKEEPER_SUMMARY, populate, StateBuilder, twoRuns } from "./fixture.js";

const NOW = (): Date => new Date("2026-05-02T07:30:00.000Z");

let root: string;
let stateDir: string;

beforeEach(() => {
  root = makeTempDir("gazette");
  stateDir = join(root, "state");
});

afterEach(() => {
  removeDir(root);
});

function fullState(): { acceptedItem: string; certificateId: string; parkedItem: string } {
  const b = new StateBuilder(stateDir);
  try {
    const made = populate(b);
    b.writeLog(twoRuns(made.parkedItem));
    b.writeGatekeeper(GATEKEEPER_SUMMARY);
    return made;
  } finally {
    b.close();
  }
}

function render(feature?: string): { html: string; markdown: string } {
  return renderGazette({ stateDir, stateName: "state", now: NOW, ...(feature === undefined ? {} : { feature }) });
}

describe("the Gazette from a populated state", () => {
  it("leads with the review decision, elapsed time, spend and gate", () => {
    fullState();
    const { markdown } = render();
    const first = markdown.indexOf("## Review decision");
    expect(first).toBeGreaterThan(0);
    expect(markdown.indexOf("## Summary")).toBeGreaterThan(first);
    expect(markdown).toContain("Human review needed: 4 actions.");
    expect(markdown).toContain("**Elapsed time:** 2 h 00 min 00 s (2026-05-01T10:00:00Z to 2026-05-01T12:00:00Z; campaign finished)");
    expect(markdown).toContain("**Spend:** $1.00 spent of a $10.00 limit; $9.00 remaining");
    expect(markdown).toContain("**Gate:** 1 of 1 class pass the SonarQube gate; 0 blockers");
    // The first run never finished, so the second start is a crash recovery, not a restart or a phase transition.
    expect(markdown).toContain("**Phase transitions:** 0");
    expect(markdown).toContain("**Crash recoveries:** 1");
    expect(markdown).toContain("**Restarts:** 0 (the coordinator started 2 times)");
    expect(markdown).toContain("[PR #7](https://github.com/example/calc/pull/7)");
  });

  it("keeps every count in the summary, zeros included", () => {
    fullState();
    const { markdown } = render();
    for (const row of [
      "| Original survivors | not available |",
      "| Clusters attempted | 4 |",
      "| Clusters accepted | 1 |",
      "| Clusters held | 1 |",
      "| Clusters rejected | 0 |",
      "| Clusters deferred | 1 |",
      "| Agent failures | 0 |",
      "| Parked items | 1 |",
      "| Distinct verified mutations | 1 |",
      "| Accepted changes | 1 |",
      "| Distinct test files | 1 |",
      "| Suspected bugs | 1 |",
      "| Unresolved mutations | 1 |",
    ]) {
      expect(markdown).toContain(row);
    }
  });

  it("renders the themed sections and the featured case from the genuine data", () => {
    const { certificateId } = fullState();
    const { markdown, html } = render();
    for (const title of ["Obituaries", "Coroner's report", "Held for questioning", "Most wanted", "Featured case", "Incident report", "The ledger", "Agent timeline", "Certificates"]) {
      expect(markdown).toContain(`## ${title}`);
      expect(html).toContain(`>${title.replace("'", "&#39;")}</h2>`);
    }
    expect(markdown).toContain("org.example.CalcGraveyardTest.boundary(org.example.CalcGraveyardTest)");
    expect(markdown).toContain(certificateId.slice(0, 12));
    // Featured case: before and after statuses of the class come from the certificate's archived files.
    expect(markdown).toContain("| KILLED | 0 | 1 |");
    expect(markdown).toContain("| SURVIVED | 1 | 0 |");
    expect(markdown).toContain("| NO\\_COVERAGE | 1 | 1 |");
    expect(markdown).toContain("Mutation score of the class (killed / total): before 0 / 2 (0.00%), after 1 / 2 (50.00%).");
    expect(markdown).toContain("Overall SUPPORTED, judged by auditor-model-x");
    expect(markdown).toContain("`npx tsx scripts/verify-certificate.ts state/certificates/wi_accepted`");
  });

  it("reports restarts, recoveries, warnings and the timeline from run.jsonl", () => {
    fullState();
    const { markdown } = render();
    expect(markdown).toContain("| phase transitions (planned) | 0 |");
    expect(markdown).toContain("| crash recoveries | 1 |");
    expect(markdown).toContain("| coordinator restarts | 0 |");
    expect(markdown).toContain("| items resumed from a saved checkpoint | 1 |");
    expect(markdown).toContain("| step attempts a dead run left open (outcome marked unknown) | 1 |");
    expect(markdown).toContain("| warnings: a native tool was probably attempted | 1 |");
    expect(markdown).toContain("| model calls that failed | 0 |");
    expect(markdown).toContain("triager made 4 CLI turns (1 expected)");
    expect(markdown).toContain("scout 2.5 s; write\\_verify not completed; write\\_verify (attempt 2) 2 min 00 s");
    expect(markdown).toContain("scout → triage");
    expect(markdown).toContain("**Coordinator running:** 1 h 50 min 04 s with a coordinator running; 9 min 56 s between runs");
  });

  it("separates the Writer's local estimate from the provider-reported cost", () => {
    fullState();
    const { markdown } = render();
    expect(markdown).toContain("**Campaign ledger cost:** $1.0000 (Writer: Tirion local estimates; Triager and Auditor: provider-reported)");
    expect(markdown).toContain("**Writer, local estimate by Tirion:** $0.2500");
    expect(markdown).toContain("**Triager and Auditor, reported by the provider:** $0.0000");
    expect(markdown).toContain("**Calls with unknown cost:** 1");
    expect(markdown).toContain("**Per verified mutation:** $1.0000");
    expect(markdown).toContain("| writer | 1 | $0.2500 | 0 | $0.2500 | local estimate by Tirion |");
  });

  it("shows the Auditor's reason for a held test and a suspected defect", () => {
    fullState();
    const { markdown } = render();
    expect(markdown).toContain("never says this");
    expect(markdown).toContain("the code accepts it");
    expect(markdown).toContain("the quote was NOT FOUND in the source");
  });
});

describe("final or provisional", () => {
  it("comes from certificate.json, never from the gatekeeper summary's current/final flag", () => {
    const b = new StateBuilder(stateDir);
    let certificateId: string;
    try {
      certificateId = populate(b).certificateId;
      b.writeGatekeeper({
        ...GATEKEEPER_SUMMARY,
        classes: [{ ...GATEKEEPER_SUMMARY.classes[0], certificates: [{ id: certificateId, current: true, final: true, supersedes: null }] }],
      });
    } finally {
      b.close();
    }
    const file = JSON.parse(readFileSync(join(stateDir, "certificates", "wi_accepted", "certificate.json"), "utf8")) as { provisional: boolean };
    expect(file.provisional).toBe(true);
    const { markdown } = render();
    expect(markdown).toContain(`\`${certificateId.slice(0, 12)}\`, provisional`);
    expect(markdown).not.toContain(`\`${certificateId.slice(0, 12)}\`, final`);
  });

  it("does not guess when the certificate is not in the state", () => {
    fullState();
    const { markdown } = render();
    expect(markdown).toContain("`ffffffffffff`, final/provisional unknown");
    expect(markdown).toContain("superseded");
  });
});

describe("escaping", () => {
  it("escapes every value that comes from the data, in both files", () => {
    const b = new StateBuilder(stateDir);
    try {
      populate(b);
      b.writeGatekeeper({
        ...GATEKEEPER_SUMMARY,
        classes: [{ ...GATEKEEPER_SUMMARY.classes[0], class: "<img src=x onerror=alert(1)>", blocker: "<script>steal()</script>", pr: { number: 9, url: "javascript:alert(1)" } }],
      });
    } finally {
      b.close();
    }
    const { html, markdown } = render();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>here</b>");
    expect(html).not.toContain('href="javascript');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;here&lt;/b&gt;");
    expect(html).toContain("&lt;script&gt;steal()&lt;/script&gt;");
    expect(markdown).not.toMatch(/(?<!\\)<(script|img)/);
    expect(markdown).not.toContain("(javascript:");
    expect(markdown).toContain("\\<script\\>alert(1)\\</script\\>");
  });

  it("redacts a secret before escaping: a token whose characters Markdown escapes does not survive", () => {
    const token = `github_pat_${"q".repeat(40)}`;
    const bearer = "Bearer abc.def.ghi-jklmnop";
    const b = new StateBuilder(stateDir);
    try {
      populate(b);
      b.writeGatekeeper({
        ...GATEKEEPER_SUMMARY,
        classes: [{ ...GATEKEEPER_SUMMARY.classes[0], blocker: `<b>"${token}"</b> & '${bearer}'` }],
      });
    } finally {
      b.close();
    }
    const { html, markdown } = render();
    // Escaped, the Markdown token reads github\_pat\_qqq...: only a redaction of the raw value catches it.
    for (const page of [html, markdown]) {
      expect(page).not.toContain("qqqqqqqq");
      expect(page).not.toContain("abc.def");
      expect(page).toContain("REDACTED");
    }
    expect(html).toContain("&lt;b&gt;&quot;");
  });

  it("is one self-contained page: no script, no external resource, light and dark, print and responsive", () => {
    fullState();
    const { html } = render();
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/\bsrc=/i);
    expect(html).not.toMatch(/@import|url\(/i);
    expect(html).not.toMatch(/animation|\btransition\s*[:-]|@keyframes/i);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("@media print");
    expect(html).toContain('name="viewport"');
    expect(html).toContain("THE GRAVEYARD GAZETTE");
    expect(html).toContain(`Campaign <code>${CAMPAIGN}</code> · 2026-05-01 (UTC) · printed 2026-05-02`);
    expect(html).not.toContain("· 2026-05-02 (UTC)");
    expect(html).toContain("<caption>");
    expect(html).toContain('<th scope="col">');
  });
});

describe("an empty state", () => {
  function emptyState(): void {
    const b = new StateBuilder(stateDir);
    b.close();
  }

  it("hides the empty detail sections but keeps the zero counts", () => {
    emptyState();
    const { html, markdown } = render();
    for (const hidden of ["Obituaries", "Coroner", "Held for questioning", "Most wanted", "Featured case", "Agent timeline", "Certificates"]) {
      expect(markdown).not.toContain(`## ${hidden}`);
      expect(html).not.toContain(hidden);
    }
    expect(markdown).toContain("| Clusters accepted | 0 |");
    expect(markdown).toContain("| Clusters held | 0 |");
    expect(markdown).toContain("| Suspected bugs | 0 |");
    expect(markdown).toContain("| Distinct verified mutations | 0 |");
    expect(markdown).toContain("No human review action is recorded.");
  });

  it("keeps the incident report and the ledger, and says which sources are missing", () => {
    emptyState();
    const { markdown } = render();
    expect(markdown).toContain("## Incident report");
    expect(markdown).toContain("| coordinator restarts | unknown (no run log) |");
    expect(markdown).toContain("| crash recoveries | unknown (no run log) |");
    expect(markdown).toContain("## The ledger");
    expect(markdown).toContain("run.jsonl (no run log");
    expect(markdown).toContain("**Per verified mutation:** undefined");
  });

  it("reports a zero restart count honestly when a log exists", () => {
    const b = new StateBuilder(stateDir);
    b.writeLog([{ runId: "run_a", events: [{ at: "2026-05-01T10:00:00.000Z", event: "campaign.started" }, { at: "2026-05-01T10:30:00.000Z", event: "campaign.finished" }] }]);
    b.close();
    const { markdown } = render();
    expect(markdown).toContain("| coordinator restarts | 0 |");
    expect(markdown).toContain("| items that ended in an infrastructure error | 0 |");
    expect(markdown).toContain("**Restarts:** 0 (the coordinator started 1 time)");
  });

  it("dates the header from the run log's first record and prints the generation date beside it", () => {
    const b = new StateBuilder(stateDir);
    b.writeLog([{ runId: "run_a", events: [{ at: "2026-05-01T10:00:00.000Z", event: "campaign.started" }, { at: "2026-05-01T10:30:00.000Z", event: "campaign.finished" }] }]);
    b.close();
    const { markdown } = render();
    expect(markdown).toContain(`Campaign \`${CAMPAIGN}\` · 2026-05-01 (UTC) · printed 2026-05-02`);
  });

  it("falls back to the generation date when there is no run log", () => {
    emptyState();
    const { markdown, html } = render();
    expect(markdown).toContain("2026-05-02 (UTC) · printed 2026-05-02");
    expect(html).toContain("2026-05-02 (UTC) · printed 2026-05-02");
  });

  it("says the Gatekeeper did not run when its summary is absent", () => {
    emptyState();
    const { markdown } = render();
    expect(markdown).toContain("**Gate:** not run");
    expect(markdown).toContain("Gatekeeper: not run.");
  });

  it("reports a gatekeeper summary that cannot be read instead of treating it as empty", () => {
    emptyState();
    mkdirSync(join(stateDir, "gatekeeper"), { recursive: true });
    writeFileSync(join(stateDir, "gatekeeper", "summary.json"), "{ not json");
    const { markdown } = render();
    expect(markdown).toContain("the summary exists but cannot be read");
  });

  it("does not need a cost ledger", () => {
    const b = new StateBuilder(stateDir, 10, false);
    b.close();
    const { markdown } = render();
    expect(markdown).toContain("**Spend:** unknown: the state holds no cost ledger");
  });

  it("refuses a directory that is not a crew state", () => {
    mkdirSync(stateDir, { recursive: true });
    expect(() => render()).toThrow(GazetteError);
  });
});

describe("the featured case", () => {
  it("defaults to the first accepted test's certificate and honours --feature", () => {
    const { certificateId } = fullState();
    expect(render().markdown).toContain(certificateId.slice(0, 16));
    expect(render(certificateId.slice(0, 10)).markdown).toContain("### Calc#atLeastTen");
    expect(render("wi_accepted").markdown).toContain("### Calc#atLeastTen");
  });

  it("fails for a certificate the state does not hold", () => {
    fullState();
    expect(() => render("deadbeefdeadbeef")).toThrow(/No certificate in this state matches/);
  });

  it("says why the statuses cannot be compared when the archive is damaged", () => {
    fullState();
    const archive = join(stateDir, "certificates", "wi_accepted", "artifacts", "verification-pit.xml");
    writeFileSync(archive, "<not-pit");
    expect(render().markdown).toContain("Statuses of the class could not be compared");
  });
});

describe("writing", () => {
  it("writes gazette.html and gazette.md atomically and leaves no temporary file", () => {
    fullState();
    const written = generateGazette({ stateDir, stateName: "state", now: NOW });
    expect(existsSync(written.html)).toBe(true);
    expect(existsSync(written.markdown)).toBe(true);
    const names = readdirSync(stateDir);
    expect(names).toContain("gazette.html");
    expect(names).toContain("gazette.md");
    expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readFileSync(written.html, "utf8")).toContain("THE GRAVEYARD GAZETTE");
  });

  it("regenerates from scratch: nothing of the previous file survives", () => {
    fullState();
    writeFileSync(join(stateDir, "gazette.md"), "STALE CONTENT FROM AN OLDER RUN\n");
    writeFileSync(join(stateDir, "gazette.html"), "<p>STALE CONTENT FROM AN OLDER RUN</p>");
    const written = generateGazette({ stateDir, stateName: "state", now: NOW });
    expect(readFileSync(written.markdown, "utf8")).not.toContain("STALE");
    expect(readFileSync(written.html, "utf8")).not.toContain("STALE");
  });

  it("leaves the previous files untouched when the state cannot be read", () => {
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "gazette.md"), "OLD\n");
    writeFileSync(join(outDir, "gazette.html"), "OLD");
    mkdirSync(stateDir, { recursive: true });
    expect(() => generateGazette({ stateDir, stateName: "state", outDir })).toThrow(GazetteError);
    expect(readFileSync(join(outDir, "gazette.md"), "utf8")).toBe("OLD\n");
    expect(readFileSync(join(outDir, "gazette.html"), "utf8")).toBe("OLD");
    expect(readdirSync(outDir).sort()).toEqual(["gazette.html", "gazette.md"]);
  });

  it("links certificates relative to another output directory", () => {
    fullState();
    const outDir = join(root, "site");
    const written = generateGazette({ stateDir, stateName: "state", outDir, now: NOW });
    expect(readFileSync(written.markdown, "utf8")).toContain("(../state/certificates/wi_accepted/certificate.md)");
    expect(readFileSync(written.html, "utf8")).toContain('href="../state/certificates/wi_accepted/certificate.md"');
    expect(readdirSync(stateDir)).not.toContain("gazette.md");
  });

  it("is deterministic for the same state and clock", () => {
    fullState();
    const first = render();
    const second = render();
    expect(second).toEqual(first);
  });
});
