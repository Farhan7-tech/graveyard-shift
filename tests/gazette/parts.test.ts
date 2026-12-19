import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LogRecord } from "../../src/log/jsonl.js";
import { code, link, paragraph, table, type GazetteDocument } from "../../src/gazette/doc.js";
import { clip, duration, testLabel } from "../../src/gazette/format.js";
import { parseGatekeeperSummary } from "../../src/gazette/gatekeeper.js";
import { escapeHtml, renderHtml, safeHref } from "../../src/gazette/render-html.js";
import { escapeMarkdown, renderMarkdown } from "../../src/gazette/render-markdown.js";
import { analyzeRecords } from "../../src/gazette/run-log.js";

function rec(ts: string, event: string, extra: Record<string, unknown> = {}, runId = "run_a"): LogRecord {
  return { ts, run_id: runId, campaign: "c", event, ...extra };
}

describe("run log analysis", () => {
  const records = [
    rec("2026-05-01T10:00:00.000Z", "campaign.started"),
    rec("2026-05-01T10:00:10.000Z", "step.executed", { item: "i1", step: "scout", attempt: 1 }),
    rec("2026-05-01T10:00:15.000Z", "step.completed", { item: "i1", step: "scout", attempt: 1 }),
    rec("2026-05-01T10:00:15.000Z", "route.chosen", { item: "i1", from: "scout", to: "record", reason: "x" }),
    rec("2026-05-01T10:20:00.000Z", "campaign.started", {}, "run_b"),
    rec("2026-05-01T10:30:00.000Z", "campaign.stopped", { reason: "budget" }, "run_b"),
  ];

  it("counts starts and measures elapsed and running time", () => {
    const facts = analyzeRecords(records, { tornLastLine: false, corruptLines: 0 });
    expect(facts.starts).toBe(2);
    // run_a never finished: the second start is a crash recovery.
    expect(facts.crashRecoveries).toBe(1);
    expect(facts.restarts).toBe(0);
    expect(facts.phaseTransitions).toBe(0);
    expect(facts.runs).toBe(2);
    expect(facts.wallSeconds).toBe(1800);
    expect(facts.activeSeconds).toBe(15 + 600);
    expect(facts.finished).toBe(false);
    expect(facts.notes.map((n) => n.text)).toEqual(["budget"]);
  });

  it("builds a timeline of stage durations and handoffs", () => {
    const facts = analyzeRecords(records, { tornLastLine: false, corruptLines: 0 });
    expect(facts.timelines).toHaveLength(1);
    expect(facts.timelines[0]?.stages).toEqual([{ step: "scout", attempt: 1, seconds: 5 }]);
    expect(facts.timelines[0]?.handoffs).toEqual([{ from: "scout", to: "record", reason: "x" }]);
  });

  it("gives zero restarts for one start", () => {
    const facts = analyzeRecords([rec("2026-05-01T10:00:00.000Z", "campaign.started"), rec("2026-05-01T10:01:00.000Z", "campaign.finished")], { tornLastLine: false, corruptLines: 0 });
    expect(facts.restarts).toBe(0);
    expect(facts.finished).toBe(true);
  });
});

describe("gatekeeper summary", () => {
  it("accepts the documented shape and tolerates null fields", () => {
    const parsed = parseGatekeeperSummary({
      campaign: "c",
      generatedAt: "2026-05-01T00:00:00Z",
      classes: [{ class: "a.B", branch: "b", head: "h", pr: null, sonar: { status: "ERROR", analysisDate: null, url: null }, correctionRounds: 2, blocker: "needs a person", certificates: [{ id: "x", current: true, supersedes: "y" }, { id: "z", final: false, supersedes: null }] }],
    });
    expect(parsed.state).toBe("present");
    if (parsed.state === "present") {
      expect(parsed.summary.classes[0]?.blocker).toBe("needs a person");
      expect(parsed.summary.classes[0]?.certificates[0]).toEqual({ id: "x", current: true, supersedes: "y" });
      // An old summary's `final` is read as `current`.
      expect(parsed.summary.classes[0]?.certificates[1]).toEqual({ id: "z", current: false, supersedes: null });
    }
  });

  it("rejects what it cannot read instead of treating it as empty", () => {
    expect(parseGatekeeperSummary([]).state).toBe("invalid");
    expect(parseGatekeeperSummary({ classes: "no" }).state).toBe("invalid");
    expect(parseGatekeeperSummary({ schema: "other", classes: [] }).state).toBe("invalid");
    expect(parseGatekeeperSummary({ classes: [{ branch: "x" }] }).state).toBe("invalid");
  });
});

describe("renderers", () => {
  const doc: GazetteDocument = {
    campaign: "c<1>",
    dateUtc: "2026-05-01",
    printedUtc: "2026-05-03",
    generatedAt: "2026-05-01T00:00:00.000Z",
    sections: [
      {
        id: "one",
        title: "One & <two>",
        blocks: [
          paragraph(["a | b ", code("x`y"), " ", link("go", "https://example.org/a(b)"), " ", link("bad", "data:text/html,x")]),
          table("Cap", ["H|1"], [["v|1"], [[code("c")]]]),
        ],
      },
    ],
  };

  it("escapes HTML text and attributes", () => {
    const html = renderHtml(doc);
    expect(html).toContain("One &amp; &lt;two&gt;");
    expect(html).toContain("c&lt;1&gt;");
    expect(html).toContain('<a href="https://example.org/a(b)">go</a>');
    expect(html).not.toContain("data:text/html");
  });

  it("allows its one stylesheet by sha256 hash, with no 'unsafe-inline' and no inline style attribute", () => {
    const html = renderHtml(doc);
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    expect(styles).toHaveLength(1);
    const hash = createHash("sha256").update(styles[0]?.[1] ?? "", "utf8").digest("base64");
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1];
    expect(csp).toBe(`default-src 'none'; style-src 'sha256-${hash}'`);
    expect(html).not.toContain("unsafe-inline");
    expect(html).not.toMatch(/\sstyle=/);
  });

  it("escapes Markdown and keeps pipes inside table cells", () => {
    const md = renderMarkdown(doc);
    expect(md).toContain("| H\\|1 |");
    expect(md).toContain("| v\\|1 |");
    expect(md).toContain("[go](https://example.org/a%28b%29)");
    expect(md).toContain("``x`y``");
  });

  it("admits only http, https, anchors and relative links", () => {
    expect(safeHref("https://a.example/x")).toBe("https://a.example/x");
    expect(safeHref("#anchor")).toBe("#anchor");
    expect(safeHref("../state/x.md")).toBe("../state/x.md");
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "//evil.example", " java\nscript:x", "file:///etc/passwd", ""]) {
      expect(safeHref(bad)).toBeNull();
    }
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
    expect(escapeMarkdown("*a* [b] `c`\nd")).toBe("\\*a\\* \\[b\\] \\`c\\` d");
  });
});

describe("formatting", () => {
  it("formats durations, clips text and shortens test ids", () => {
    expect(duration(2.5)).toBe("2.5 s");
    expect(duration(59)).toBe("59 s");
    expect(duration(125)).toBe("2 min 05 s");
    expect(duration(3725)).toBe("1 h 02 min 05 s");
    expect(duration(Number.NaN)).toBe("unknown");
    expect(clip("a  b\n c", 100)).toBe("a b c");
    expect(clip("abcdefghij", 5)).toBe("abcd…");
    expect(testLabel("org.x.YTest.[engine:junit-jupiter]/[class:org.x.YTest]/[method:foo()]")).toBe("YTest#foo()");
    expect(testLabel("org.x.YTest.foo(org.x.YTest)")).toBe("org.x.YTest.foo(org.x.YTest)");
  });
});
