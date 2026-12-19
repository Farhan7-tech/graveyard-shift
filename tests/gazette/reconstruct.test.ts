/**
 * The corrected Gatekeeper summary (rebuilt from run.jsonl, the class files and the certificates), the Gazette that
 * renders it as a CORRECTED EDITION, and the run-log lifecycle classification.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GazetteError } from "../../src/gazette/certificates.js";
import { renderGazette } from "../../src/gazette/generate.js";
import type { LogRecord } from "../../src/log/jsonl.js";
import { analyzeRecords } from "../../src/gazette/run-log.js";
import { CORRECTED_SUMMARY_NAME, reconstructGatekeeperSummary, ReconstructError, type DerivedGatekeeperSummary } from "../../src/gatekeeper/reconstruct.js";
import { buildSummary, writeClassState } from "../../src/gatekeeper/summary.js";
import type { ClassState } from "../../src/gatekeeper/types.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { CAMPAIGN, populate, StateBuilder, type LogEvent } from "./fixture.js";

const OLD = "org.apache.commons.validator.CreditCardValidator";
const NEW = "org.apache.commons.validator.routines.CreditCardValidator";
const CALC = "org.example.Calc";
const H1 = "a".repeat(40);
const H2 = "c".repeat(40);
const H3 = "d".repeat(40);
const HC = "b".repeat(40);
const id = (ch: string): string => ch.repeat(64);
const DERIVED_AT = new Date("2026-12-19T08:00:00.000Z");

let root: string;
let stateDir: string;

beforeEach(() => {
  root = makeTempDir("reconstruct");
  stateDir = join(root, "state");
});

afterEach(() => removeDir(root));

function sha(relative: string): string {
  return createHash("sha256").update(readFileSync(join(stateDir, relative))).digest("hex");
}

function ev(at: string, event: string, fields: Record<string, string | number | null> = {}, item?: string): LogEvent {
  return { at, event, fields, ...(item === undefined ? {} : { item }) };
}

/** The class file of the second class: it disagrees with the log (an older head, a passing gate, no blocker). */
function newClassFile(): ClassState {
  return {
    className: NEW,
    class: "CreditCardValidator",
    testPath: "src/test/java/org/apache/commons/validator/routines/CreditCardValidatorGraveyardTest.java",
    branch: "graveyard/camp-1/routines",
    base: "0".repeat(40),
    head: H2,
    items: ["wi_new"],
    pr: { number: 6, url: "https://github.com/example/validator/pull/6" },
    sonar: { status: "OK", analysisDate: "2026-12-18T05:00:00+0000", url: "https://sonar.example/pr/6" },
    correctionRounds: 0,
    blocker: null,
    certificates: [{ id: id("1"), supersedes: id("2"), final: true, itemId: "wi_new", dir: "certificates/wi_new", commit: H2 }],
  };
}

/**
 * A state like the official campaign's: a crew run, then the Gatekeeper as a second coordinator run. The old class's
 * file was overwritten through the simple-name key, so only the summary's second class survives; the log holds all three.
 */
function officialState(): void {
  const b = new StateBuilder(stateDir);
  try {
    populate(b);
    const gk: LogEvent[] = [
      ev("2026-12-18T01:00:00.000Z", "campaign.started"),
      ev("2026-12-18T01:00:01.000Z", "item.started", { key: `gatekeeper:${OLD}:${H1.slice(0, 12)}` }, "gk_old"),
      ev("2026-12-18T01:00:02.000Z", "gatekeeper.planned", { class: "CreditCardValidator", head: H1, branch: "graveyard/camp-1/old", items: 1, problem: null }, "gk_old"),
      ev("2026-12-18T01:00:03.000Z", "effect.confirmed", { kind: "github-push", reference: `graveyard/camp-1/old@${H1}` }, "gk_old"),
      ev("2026-12-18T01:00:04.000Z", "effect.confirmed", { kind: "github-pr", reference: "#2" }, "gk_old"),
      ev("2026-12-18T01:00:05.000Z", "certificate.reissued", { id: id("e"), supersedes: id("f"), head: H1 }, "gk_old"),
      ev("2026-12-18T01:00:06.000Z", "gatekeeper.decision", { stage: 1, gate: "OK" }, "gk_old"),
      ev("2026-12-18T01:00:07.000Z", "gatekeeper.class_done", { class: "CreditCardValidator", head: H1, blocker: null, sonar: "OK" }, "gk_old"),
      ev("2026-12-18T02:00:01.000Z", "item.started", { key: `gatekeeper:${NEW}:${H2.slice(0, 12)}` }, "gk_new"),
      ev("2026-12-18T02:00:02.000Z", "gatekeeper.planned", { class: "CreditCardValidator", head: H2, branch: "graveyard/camp-1/routines", items: 1, problem: null }, "gk_new"),
      ev("2026-12-18T02:00:04.000Z", "effect.confirmed", { kind: "github-pr", reference: "#6" }, "gk_new"),
      ev("2026-12-18T02:00:05.000Z", "certificate.reissued", { id: id("1"), supersedes: id("2"), head: H2 }, "gk_new"),
      ev("2026-12-18T02:00:06.000Z", "gatekeeper.decision", { stage: 1, gate: "ERROR" }, "gk_new"),
      ev("2026-12-18T02:00:07.000Z", "gatekeeper.correction_committed", { from: H2, head: H3 }, "gk_new"),
      ev("2026-12-18T02:00:08.000Z", "certificate.reissued", { id: id("3"), supersedes: id("1"), head: H3 }, "gk_new"),
      ev("2026-12-18T02:00:09.000Z", "gatekeeper.decision", { stage: 2, gate: "ERROR" }, "gk_new"),
      ev("2026-12-18T02:00:10.000Z", "gatekeeper.class_done", { class: "CreditCardValidator", head: H3, blocker: "SonarQube still reports issues", sonar: "ERROR" }, "gk_new"),
      ev("2026-12-18T03:00:01.000Z", "item.started", { key: `gatekeeper:${CALC}:${HC.slice(0, 12)}` }, "gk_calc"),
      ev("2026-12-18T03:00:02.000Z", "gatekeeper.planned", { class: "Calc", head: HC, branch: "graveyard/camp-1/calc", items: 1, problem: null }, "gk_calc"),
      ev("2026-12-18T03:00:03.000Z", "effect.confirmed", { kind: "github-pr", reference: "#9" }, "gk_calc"),
      ev("2026-12-18T03:00:04.000Z", "gatekeeper.class_done", { class: "Calc", head: HC, blocker: null, sonar: "OK" }, "gk_calc"),
      ev("2026-12-18T03:00:05.000Z", "campaign.finished", { counts: 0 }),
    ];
    b.writeLog([
      { runId: "run_crew", events: [ev("2026-12-17T20:00:00.000Z", "campaign.started"), ev("2026-12-18T00:00:00.000Z", "campaign.finished")] },
      { runId: "run_gk", events: gk },
    ]);
    writeClassState(stateDir, newClassFile());
    // The original edition: only the surviving class.
    b.writeGatekeeper(buildSummary(CAMPAIGN, [newClassFile()], new Date("2026-12-18T04:00:00.000Z")));
  } finally {
    b.close();
  }
}

function reconstruct(out = CORRECTED_SUMMARY_NAME): DerivedGatekeeperSummary {
  return reconstructGatekeeperSummary({ stateDir, outPath: join(stateDir, ...out.split("/")), now: DERIVED_AT });
}

describe("reconstructing the Gatekeeper summary", () => {
  it("recovers both same-simple-name classes with their PRs, heads and certificate chains", () => {
    officialState();
    const before = { log: sha("run.jsonl"), summary: sha("gatekeeper/summary.json") };
    const summary = reconstruct();
    expect(summary.schema).toBe("gs.gatekeeper.v1");
    expect(summary.derived).toBe(true);
    expect(summary.derivedAt).toBe("2026-12-19T08:00:00.000Z");
    expect(summary.derivedFrom).toEqual({ runLog: { path: "run.jsonl", sha256: before.log }, summary: { path: "gatekeeper/summary.json", sha256: before.summary } });
    expect(summary.note).toContain("original gatekeeper/summary.json is preserved");
    expect(summary.classes.map((c) => c.className)).toEqual([OLD, NEW, CALC]);

    const [old, routines, calc] = summary.classes;
    expect(old?.class).toBe("CreditCardValidator");
    expect(old?.pr?.number).toBe(2);
    expect(old?.head).toBe(H1);
    expect(old?.branch).toBe("graveyard/camp-1/old");
    expect(old?.sonar.status).toBe("OK");
    expect(old?.blocker).toBeNull();
    expect(old?.certificates).toEqual([
      { id: id("f"), current: false, supersedes: null },
      { id: id("e"), current: true, supersedes: id("f") },
    ]);

    expect(routines?.pr?.number).toBe(6);
    expect(routines?.pr?.url).toBe("https://github.com/example/validator/pull/6");
    // The log's latest decision wins over the class file.
    expect(routines?.head).toBe(H3);
    expect(routines?.sonar.status).toBe("ERROR");
    expect(routines?.blocker).toBe("SonarQube still reports issues");
    expect(routines?.correctionRounds).toBe(1);
    expect(routines?.certificates).toEqual([
      { id: id("2"), current: false, supersedes: null },
      { id: id("1"), current: false, supersedes: id("2") },
      { id: id("3"), current: true, supersedes: id("1") },
    ]);

    // A class with a certificate file and no reissue: current by its final candidate commit.
    expect(calc?.pr?.number).toBe(9);
    expect(calc?.certificates).toHaveLength(1);
    expect(calc?.certificates[0]).toMatchObject({ current: true, supersedes: null });

    const fields = summary.discrepancies.filter((d) => d.className === NEW).map((d) => d.field);
    expect(fields).toEqual(expect.arrayContaining(["head", "blocker", "sonar.status", "correctionRounds"]));
    expect(fields.some((f) => f.startsWith("certificates."))).toBe(true);
    expect(summary.discrepancies.filter((d) => d.className === OLD)).toEqual([]);
    // The URL of the old class's pull request is worked out from the others and said so.
    expect(old?.pr?.url).toBe("https://github.com/example/validator/pull/2");
    expect(summary.inferred.join("\n")).toContain(`${OLD}: the URL of pull request #2`);

    // The sources are untouched and the file on disk is what was returned.
    expect(sha("run.jsonl")).toBe(before.log);
    expect(sha("gatekeeper/summary.json")).toBe(before.summary);
    expect(JSON.parse(readFileSync(join(stateDir, "gatekeeper", "summary.corrected.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(summary)));
  });

  /** Records a SonarQube result in the external block of the Calc certificate, as the Gatekeeper does after a run. */
  function recordExternal(pullRequest: number, head: string): void {
    const file = join(stateDir, "certificates", "wi_accepted", "certificate.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    doc["external"] = { state: "recorded", sonarProject: "calc", pullRequest, analysis: "2026-12-18T03:30:00+0000", head, status: "OK", checkedAt: "2026-12-18T03:31:00.000Z", url: "https://sonar.example/pr/9" };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  }

  it("takes the SonarQube link of a class without a class file from its current certificate's external block, and says so", () => {
    officialState();
    recordExternal(9, HC);
    const summary = reconstruct();
    const calc = summary.classes.find((c) => c.className === CALC);
    expect(calc?.sonar).toEqual({ status: "OK", analysisDate: "2026-12-18T03:30:00+0000", url: "https://sonar.example/pr/9" });
    expect(summary.sources).toHaveLength(1);
    expect(summary.sources[0]).toContain(`${CALC}: the SonarQube url and analysis date are taken from the external block of certificate `);
    expect(summary.sources[0]).toContain("certificates/wi_accepted/certificate.json");
    // A recorded source is not an inference.
    expect(summary.inferred.join("\n")).not.toContain("SonarQube");
    // The class that has a class file keeps its own link and is not listed as a source.
    expect(summary.classes.find((c) => c.className === NEW)?.sonar.url).toBeNull();
  });

  it("does not use an external block of another pull request or head", () => {
    officialState();
    recordExternal(7, HC);
    expect(reconstruct().classes.find((c) => c.className === CALC)?.sonar).toEqual({ status: "OK", analysisDate: null, url: null });
    recordExternal(9, H1);
    const summary = reconstruct();
    expect(summary.classes.find((c) => c.className === CALC)?.sonar.url).toBeNull();
    expect(summary.sources).toEqual([]);
  });

  it("refuses to overwrite summary.json or any other existing file, but may rewrite its own output", () => {
    officialState();
    const original = sha("gatekeeper/summary.json");
    expect(() => reconstruct("gatekeeper/summary.json")).toThrow(ReconstructError);
    expect(() => reconstruct("run.jsonl")).toThrow(ReconstructError);
    expect(sha("gatekeeper/summary.json")).toBe(original);

    writeFileSync(join(stateDir, "gatekeeper", "other.json"), '{"keep":"me"}');
    expect(() => reconstruct("gatekeeper/other.json")).toThrow(/not a previous derived summary/);
    expect(readFileSync(join(stateDir, "gatekeeper", "other.json"), "utf8")).toBe('{"keep":"me"}');
    expect(() => reconstruct("gatekeeper/classes/x.json")).toThrow(ReconstructError);

    reconstruct();
    expect(() => reconstruct()).not.toThrow();
    expect(sha("gatekeeper/summary.json")).toBe(original);
  });

  describe("certificate currency of a blocked class", () => {
    const BLOCKED = "org.example.BlockedValidator";
    const HB = "e".repeat(40);

    function blockedState(extra: LogEvent[], certificates: ClassState["certificates"]): DerivedGatekeeperSummary {
      const b = new StateBuilder(stateDir);
      try {
        populate(b);
        const file: ClassState = {
          ...newClassFile(),
          className: BLOCKED,
          class: "BlockedValidator",
          items: ["wi_a", "wi_b"],
          head: HB,
          pr: { number: 11, url: "https://github.com/example/validator/pull/11" },
          certificates,
        };
        b.writeLog([
          {
            runId: "run_gk",
            events: [
              ev("2026-12-18T01:00:00.000Z", "campaign.started"),
              ev("2026-12-18T01:00:01.000Z", "item.started", { key: `gatekeeper:${BLOCKED}:${HB.slice(0, 12)}` }, "gk_b"),
              ev("2026-12-18T01:00:02.000Z", "gatekeeper.planned", { class: "BlockedValidator", head: HB, branch: "graveyard/camp-1/blocked", items: 2, problem: null }, "gk_b"),
              ev("2026-12-18T01:00:03.000Z", "effect.confirmed", { kind: "github-pr", reference: "#11" }, "gk_b"),
              ...extra.map((e) => ({ ...e, item: "gk_b" })),
              ev("2026-12-18T01:00:09.000Z", "gatekeeper.class_done", { class: "BlockedValidator", head: HB, blocker: "SonarQube still reports issues", sonar: "ERROR" }, "gk_b"),
              ev("2026-12-18T01:00:10.000Z", "campaign.finished", { counts: 0 }),
            ],
          },
        ]);
        writeClassState(stateDir, file);
        b.writeGatekeeper(buildSummary(CAMPAIGN, [file], new Date("2026-12-18T04:00:00.000Z")));
      } finally {
        b.close();
      }
      return reconstruct();
    }

    it("keeps every certificate that nothing supersedes current, whatever its commit", () => {
      const summary = blockedState([], [
        { id: id("7"), supersedes: null, final: true, itemId: "wi_a", dir: "certificates/wi_a", commit: H1 },
        { id: id("8"), supersedes: null, final: true, itemId: "wi_b", dir: "certificates/wi_b", commit: H2 },
      ]);
      const certs = summary.classes.find((c) => c.className === BLOCKED)?.certificates;
      expect(certs).toEqual(
        expect.arrayContaining([
          { id: id("7"), current: true, supersedes: null },
          { id: id("8"), current: true, supersedes: null },
        ]),
      );
      expect(certs?.every((c) => c.current)).toBe(true);
    });

    it("marks a reissued certificate not current and its replacement current", () => {
      const summary = blockedState([ev("2026-12-18T01:00:05.000Z", "certificate.reissued", { id: id("9"), supersedes: id("7"), head: HB })], [
        { id: id("7"), supersedes: null, final: true, itemId: "wi_a", dir: "certificates/wi_a", commit: H1 },
        { id: id("8"), supersedes: null, final: true, itemId: "wi_b", dir: "certificates/wi_b", commit: H2 },
      ]);
      const certs = summary.classes.find((c) => c.className === BLOCKED)?.certificates ?? [];
      const byId = new Map(certs.map((c) => [c.id, c]));
      expect(byId.get(id("7"))?.current).toBe(false);
      expect(byId.get(id("9"))).toMatchObject({ current: true, supersedes: id("7") });
      expect(byId.get(id("8"))?.current).toBe(true);
    });
  });

  it("refuses a state without Gatekeeper items in its log", () => {
    const b = new StateBuilder(stateDir);
    b.writeLog([{ runId: "run_a", events: [ev("2026-12-18T01:00:00.000Z", "campaign.started")] }]);
    b.writeGatekeeper({ schema: "gs.gatekeeper.v1", campaign: CAMPAIGN, generatedAt: "2026-12-18T00:00:00.000Z", classes: [] });
    b.close();
    expect(() => reconstruct()).toThrow(/no Gatekeeper items/);
  });
});

describe("the Gazette of a corrected edition", () => {
  const NOW = (): Date => new Date("2026-12-19T09:00:00.000Z");

  it("states the corrected edition prominently and shows both same-name classes", () => {
    officialState();
    reconstruct();
    const { markdown, html } = renderGazette({ stateDir, stateName: "state", now: NOW, gatekeeperSummary: CORRECTED_SUMMARY_NAME });
    expect(markdown.indexOf("CORRECTED EDITION")).toBeLessThan(markdown.indexOf("## Summary"));
    expect(markdown).toContain("derived on 2026-12-19T08:00:00Z");
    expect(markdown).toContain("The original edition's file, gatekeeper/summary.json, is unchanged.");
    expect(markdown).toContain(OLD);
    expect(markdown).toContain(NEW);
    expect(markdown).toContain("[#2](https://github.com/example/validator/pull/2)");
    expect(markdown).toContain("[#6](https://github.com/example/validator/pull/6)");
    expect(markdown).toContain("**Phase transitions:** 1");
    expect(markdown).toContain("**Crash recoveries:** 0");
    expect(markdown).toContain("**Restarts:** 0 (the coordinator started 2 times)");
    expect(markdown).toContain("| phase transitions (planned) | 1 |");
    expect(markdown).toContain("| crash recoveries | 0 |");
    expect(markdown).toContain("| coordinator restarts | 0 |");
    expect(html).toContain("CORRECTED EDITION");
  });

  it("is unchanged without the option: the original edition, no banner", () => {
    officialState();
    reconstruct();
    const { markdown } = renderGazette({ stateDir, stateName: "state", now: NOW });
    expect(markdown).not.toContain("CORRECTED EDITION");
    // The original edition has the one class the old summary kept, under its simple name, and not the lost PR #2.
    expect(markdown).toContain("| CreditCardValidator | graveyard/camp-1/routines |");
    expect(markdown).not.toContain("pull/2)");
    expect(markdown).not.toContain("derived on");
  });

  it("refuses a summary that does not say it is derived, and a file that is absent", () => {
    officialState();
    expect(() => renderGazette({ stateDir, stateName: "state", now: NOW, gatekeeperSummary: "gatekeeper/summary.json" })).toThrow(GazetteError);
    expect(() => renderGazette({ stateDir, stateName: "state", now: NOW, gatekeeperSummary: "gatekeeper/missing.json" })).toThrow(GazetteError);
    mkdirSync(join(stateDir, "gatekeeper"), { recursive: true });
    const forged = JSON.parse(readFileSync(join(stateDir, "gatekeeper", "summary.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(stateDir, "gatekeeper", "forged.json"), JSON.stringify({ ...forged, derived: "yes" }));
    expect(() => renderGazette({ stateDir, stateName: "state", now: NOW, gatekeeperSummary: "gatekeeper/forged.json" })).toThrow(/derived/);
  });
});

function rec(ts: string, event: string, extra: Record<string, unknown> = {}, runId = "run_a"): LogRecord {
  return { ts, run_id: runId, campaign: "c", event, ...extra };
}

function lifecycle(records: readonly LogRecord[]): [number, number, number] {
  const facts = analyzeRecords(records, { tornLastLine: false, corruptLines: 0 });
  return [facts.phaseTransitions, facts.crashRecoveries, facts.restarts];
}

describe("run-log lifecycle", () => {
  const first = [rec("2026-12-18T00:00:00.000Z", "campaign.started"), rec("2026-12-18T01:00:00.000Z", "campaign.finished")];

  it("calls a new run after a finished one with a Gatekeeper first item a phase transition", () => {
    const records = [...first, rec("2026-12-18T02:00:00.000Z", "campaign.started", {}, "run_b"), rec("2026-12-18T02:00:01.000Z", "item.started", { item: "g", key: `gatekeeper:${OLD}:${H1.slice(0, 12)}` }, "run_b")];
    expect(lifecycle(records)).toEqual([1, 0, 0]);
  });

  it("calls a new run after a run that never finished a crash recovery", () => {
    const records = [rec("2026-12-18T00:00:00.000Z", "campaign.started"), rec("2026-12-18T00:10:00.000Z", "item.started", { item: "i", key: "cluster-1" }), rec("2026-12-18T00:20:00.000Z", "campaign.started", {}, "run_b"), rec("2026-12-18T00:20:01.000Z", "item.resumed", { item: "i", key: "cluster-1" }, "run_b")];
    expect(lifecycle(records)).toEqual([0, 1, 0]);
    // Even when the resumed run goes on to Gatekeeper work: the previous run never finished.
    expect(lifecycle([rec("2026-12-18T00:00:00.000Z", "campaign.started"), rec("2026-12-18T00:20:00.000Z", "campaign.started", {}, "run_b"), rec("2026-12-18T00:20:01.000Z", "item.started", { item: "g", key: `gatekeeper:${OLD}:${H1.slice(0, 12)}` }, "run_b")])).toEqual([0, 1, 0]);
  });

  it("calls any other later start a manual restart", () => {
    const records = [...first, rec("2026-12-18T02:00:00.000Z", "campaign.started", {}, "run_b"), rec("2026-12-18T02:00:01.000Z", "item.started", { item: "i", key: "cluster-9" }, "run_b")];
    expect(lifecycle(records)).toEqual([0, 0, 1]);
    // A finished run followed by a start with no item at all is not a planned transition either.
    expect(lifecycle([...first, rec("2026-12-18T02:00:00.000Z", "campaign.started", {}, "run_b")])).toEqual([0, 0, 1]);
  });

  it("gives zeros for a single run", () => {
    expect(lifecycle(first)).toEqual([0, 0, 0]);
  });

  it("counts a mix of all three separately", () => {
    const records = [
      rec("2026-12-18T00:00:00.000Z", "campaign.started"),
      rec("2026-12-18T00:10:00.000Z", "campaign.started", {}, "run_b"),
      rec("2026-12-18T00:20:00.000Z", "campaign.finished", {}, "run_b"),
      rec("2026-12-18T00:30:00.000Z", "campaign.started", {}, "run_c"),
      rec("2026-12-18T00:30:01.000Z", "item.started", { item: "i", key: "cluster-1" }, "run_c"),
      rec("2026-12-18T00:40:00.000Z", "campaign.finished", {}, "run_c"),
      rec("2026-12-18T00:50:00.000Z", "campaign.started", {}, "run_d"),
      rec("2026-12-18T00:50:01.000Z", "item.started", { item: "g", key: `gatekeeper:${NEW}:${H2.slice(0, 12)}` }, "run_d"),
    ];
    expect(lifecycle(records)).toEqual([1, 1, 1]);
  });
});
