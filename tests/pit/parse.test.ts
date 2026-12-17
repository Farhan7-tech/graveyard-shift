import { describe, expect, it } from "vitest";
import { MUTATION_STATUSES, PitParseError, parseMutationsXml, pitReportProblem } from "../../src/pit/parse.js";
import { ALL_STATUSES, MUTATORS, mutationXml, reportXml, withoutField } from "./fixtures.js";

describe("pitReportProblem", () => {
  const problemOf = (xml: string): string | null => pitReportProblem(parseMutationsXml(xml));

  it("ignores partial='true', which PIT 1.31 writes into complete reports", () => {
    expect(problemOf(reportXml([mutationXml()], " partial='true'"))).toBeNull();
    expect(problemOf(reportXml([mutationXml()], " partial='false'"))).toBeNull();
  });

  it("rejects a report with no mutation or with an unfinished one", () => {
    expect(problemOf(reportXml([]))).toMatch(/no mutations/);
    expect(problemOf(reportXml([mutationXml(), mutationXml({ status: "NOT_STARTED", indexes: ["6"] })]))).toMatch(/incomplete/);
    expect(problemOf(reportXml([mutationXml({ status: "STARTED" })]))).toMatch(/incomplete/);
  });
});

describe("parseMutationsXml", () => {
  it("parses every known status and keeps each distinct", () => {
    const xml = reportXml(
      ALL_STATUSES.map((status, i) => mutationXml({ status, indexes: [String(i)] })),
    );
    const report = parseMutationsXml(xml);
    expect(report.mutations.map((m) => m.status)).toEqual([...ALL_STATUSES]);
    expect(new Set(report.mutations.map((m) => m.status)).size).toBe(MUTATION_STATUSES.length);
    expect(report.partial).toBe(true);
    expect(report.unknownFields).toEqual([]);
  });

  it("reads every field of a mutation without coercing names", () => {
    const xml = reportXml([
      mutationXml({
        detected: "false",
        status: "SURVIVED",
        numberOfTestsRun: "0",
        lineNumber: "007",
        indexes: ["3", "12"],
        blocks: ["0", "2"],
        killingTests: "",
        succeedingTests: "a.T.one(a.T)|a.T.two(a.T)",
      }),
    ]);
    const [m] = parseMutationsXml(xml).mutations;
    expect(m).toMatchObject({
      sourceFile: "ISBNValidator.java",
      mutatedClass: "org.apache.commons.validator.routines.ISBNValidator",
      mutatedMethod: "validate",
      methodDescription: "(Ljava/lang/String;)Z",
      lineNumber: 7,
      mutator: MUTATORS.BOUNDARY,
      indexes: [3, 12],
      blocks: [0, 2],
      status: "SURVIVED",
      detected: false,
      numberOfTestsRun: 0,
      killingTests: [],
      succeedingTests: ["a.T.one(a.T)", "a.T.two(a.T)"],
    });
    expect(m?.key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps <init> and <clinit> names and decodes entities", () => {
    const xml = reportXml([
      mutationXml({
        mutatedMethod: "&lt;init&gt;",
        methodDescription: "(Ljava/lang/String;)V",
        description: "removed call to &quot;x&quot; &amp; &apos;y&apos; &lt;z&gt;",
        indexes: ["1"],
      }),
      mutationXml({ mutatedMethod: "&lt;clinit&gt;", methodDescription: "()V", indexes: ["2"] }),
    ]);
    const [a, b] = parseMutationsXml(xml).mutations;
    expect(a?.mutatedMethod).toBe("<init>");
    expect(b?.mutatedMethod).toBe("<clinit>");
    expect(a?.description).toBe(`removed call to "x" & 'y' <z>`);
  });

  it("decodes numeric character references once, without double decoding", () => {
    const xml = reportXml([
      mutationXml({ description: "a&#38;b &#x41; &#60;i&#62; &amp;#38; &#38;lt;" }),
    ]);
    expect(parseMutationsXml(xml).mutations[0]?.description).toBe("a&b A <i> &#38; &lt;");
  });

  it("rejects an invalid character reference", () => {
    const xml = reportXml([mutationXml({ description: "bad &#0; ref" })]);
    expect(() => parseMutationsXml(xml)).toThrow(/invalid character reference/);
  });

  it("does not trim names or text", () => {
    const xml = reportXml([mutationXml({ description: "  padded  ", sourceFile: " A.java " })]);
    const [m] = parseMutationsXml(xml).mutations;
    expect(m?.description).toBe("  padded  ");
    expect(m?.sourceFile).toBe(" A.java ");
  });

  it("accepts an empty mutation list as a complete file", () => {
    expect(parseMutationsXml(reportXml([])).mutations).toEqual([]);
    expect(parseMutationsXml("<mutations/>").mutations).toEqual([]);
  });

  it("strips a byte order mark", () => {
    expect(parseMutationsXml(`\ufeff${reportXml([mutationXml()])}`).mutations).toHaveLength(1);
  });

  it("reports unknown elements and attributes instead of dropping them silently", () => {
    const xml = reportXml(
      [mutationXml({ extra: "<coveredBy>x</coveredBy>" }).replace("numberOfTestsRun='12'", "numberOfTestsRun='12' extra='1'")],
      " partial='false' generator='x'",
    );
    const report = parseMutationsXml(xml);
    expect(report.partial).toBe(false);
    expect(report.unknownFields).toEqual(["@extra", "@generator", "coveredBy"]);
  });

  describe("errors, never a silent skip", () => {
    it("rejects an unknown status", () => {
      const xml = reportXml([mutationXml({ status: "WOBBLY" })]);
      expect(() => parseMutationsXml(xml)).toThrow(/unknown status "WOBBLY"/);
    });

    it("rejects a lower-case status", () => {
      expect(() => parseMutationsXml(reportXml([mutationXml({ status: "killed" })]))).toThrow(PitParseError);
    });

    it.each([
      "sourceFile",
      "mutatedClass",
      "mutatedMethod",
      "methodDescription",
      "lineNumber",
      "mutator",
      "indexes",
      "blocks",
      "killingTests",
      "succeedingTests",
      "description",
    ])("rejects a mutation with no <%s>", (name) => {
      const xml = reportXml([withoutField(mutationXml(), name)]);
      expect(() => parseMutationsXml(xml)).toThrow(new RegExp(`missing required <${name}>`));
    });

    it.each(["status", "detected", "numberOfTestsRun"])("rejects a mutation with no %s attribute", (name) => {
      const xml = reportXml([mutationXml().replace(new RegExp(` ${name}='[^']*'`), "")]);
      expect(() => parseMutationsXml(xml)).toThrow(new RegExp(`missing required attribute ${name}`));
    });

    it("rejects a bad detected flag and non-numeric counts", () => {
      expect(() => parseMutationsXml(reportXml([mutationXml({ detected: "yes" })]))).toThrow(/detected/);
      expect(() => parseMutationsXml(reportXml([mutationXml({ numberOfTestsRun: "1.5" })]))).toThrow(
        /numberOfTestsRun/,
      );
      expect(() => parseMutationsXml(reportXml([mutationXml({ lineNumber: "x" })]))).toThrow(/lineNumber/);
      expect(() => parseMutationsXml(reportXml([mutationXml({ indexes: ["1", "z"] })]))).toThrow(/index/);
    });

    it("rejects empty identity fields and an empty index list", () => {
      expect(() => parseMutationsXml(reportXml([mutationXml({ mutator: "" })]))).toThrow(/empty/);
      expect(() => parseMutationsXml(reportXml([mutationXml({ indexes: [] })]))).toThrow(/no identity/);
    });

    it("rejects an empty mutation element", () => {
      expect(() => parseMutationsXml("<mutations><mutation/></mutations>")).toThrow(/mutation #1/);
    });

    it("rejects a repeated plain field", () => {
      const xml = reportXml([mutationXml().replace("</mutation>", "<description>again</description></mutation>")]);
      expect(() => parseMutationsXml(xml)).toThrow(/<description> must appear once/);
    });

    it("rejects a truncated file at several cut points", () => {
      const full = reportXml([mutationXml({ indexes: ["1"] }), mutationXml({ indexes: ["2"] })]);
      const cuts = [
        full.trimEnd().length - 1,
        full.lastIndexOf("</mutations>"),
        full.lastIndexOf("</mutation>"),
        full.lastIndexOf("<description>") + 5,
        full.indexOf("<mutation ") + 10,
      ];
      for (const cut of cuts) {
        expect(() => parseMutationsXml(full.slice(0, cut)), `cut at ${cut}`).toThrow(PitParseError);
      }
    });

    it("rejects empty and non-XML input", () => {
      expect(() => parseMutationsXml("")).toThrow(/empty report/);
      expect(() => parseMutationsXml("   \n")).toThrow(/empty report/);
      expect(() => parseMutationsXml("not xml")).toThrow(PitParseError);
    });

    it("rejects the wrong root, DOCTYPE and CDATA", () => {
      expect(() => parseMutationsXml("<other/>")).toThrow(/unexpected top-level|root element/);
      expect(() => parseMutationsXml(`<!DOCTYPE x><mutations/>`)).toThrow(/DOCTYPE/);
      const cdata = reportXml([mutationXml().replace("changed conditional boundary", "<![CDATA[x]]>")]);
      expect(() => parseMutationsXml(cdata)).toThrow(/CDATA/);
    });

    it("rejects an unexpected child or stray text in the root and in a mutation", () => {
      expect(() => parseMutationsXml("<mutations><other/></mutations>")).toThrow(/unexpected child <other>/);
      expect(() => parseMutationsXml("<mutations>stray</mutations>")).toThrow(/unexpected text/);
      expect(() => parseMutationsXml(reportXml([mutationXml().replace("</mutation>", "stray</mutation>")]))).toThrow(
        /unexpected text/,
      );
    });

    it("rejects a bad partial attribute", () => {
      expect(() => parseMutationsXml(reportXml([], " partial='maybe'"))).toThrow(/partial/);
    });

    it("rejects duplicate keys, naming both positions", () => {
      const xml = reportXml([mutationXml(), mutationXml({ status: "SURVIVED", lineNumber: "99" })]);
      expect(() => parseMutationsXml(xml)).toThrow(/duplicate mutation key .*mutation #2 repeats mutation #1/);
    });

    it("treats a different index, mutator, descriptor, method or class as a different key", () => {
      const xml = reportXml([
        mutationXml(),
        mutationXml({ indexes: ["6"] }),
        mutationXml({ mutator: MUTATORS.NEGATE }),
        mutationXml({ methodDescription: "(I)Z" }),
        mutationXml({ mutatedMethod: "other" }),
        mutationXml({ mutatedClass: "a.B" }),
      ]);
      expect(new Set(parseMutationsXml(xml).mutations.map((m) => m.key)).size).toBe(6);
    });
  });
});
