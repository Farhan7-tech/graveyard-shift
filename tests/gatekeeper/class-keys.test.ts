/**
 * Two classes that share a simple name (org.apache.commons.validator.CreditCardValidator and ...routines.CreditCardValidator)
 * keep separate Gatekeeper files, survive a restart and stay apart in the summary; files of an older campaign are still read.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseGatekeeperSummary } from "../../src/gazette/gatekeeper.js";
import { publishFailures, recordPublishFailure, resetPublishFailures, resolveClassState } from "../../src/gatekeeper/retry.js";
import { classFileStem, classStatePath, gatekeeperDir, persistClassState, readClassStates, writeSummary } from "../../src/gatekeeper/summary.js";
import { GatekeeperError, SUMMARY_SCHEMA, type ClassState, type GatekeeperSummary } from "../../src/gatekeeper/types.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

const OLD = "org.apache.commons.validator.CreditCardValidator";
const NEW = "org.apache.commons.validator.routines.CreditCardValidator";
const NOW = new Date("2026-12-18T00:00:00.000Z");

let stateDir: string;
beforeEach(() => {
  stateDir = makeTempDir("gatekeeper-keys");
});
afterEach(() => removeDir(stateDir));

function stateOf(className: string, head: string, pr: number, certificate: string, over: Partial<ClassState> = {}): ClassState {
  return {
    className,
    class: className.slice(className.lastIndexOf(".") + 1),
    testPath: `${className.replaceAll(".", "/")}GraveyardTest.java`,
    branch: `graveyard/camp/${className.replaceAll(".", "-")}`,
    base: "b".repeat(40),
    head,
    items: [`item-${pr}`],
    pr: { number: pr, url: `https://github.com/example/validator/pull/${pr}` },
    sonar: { status: "OK", analysisDate: `2026-12-18T0${pr}:00:00+0000`, url: `https://sonar.example/pr/${pr}` },
    correctionRounds: 0,
    blocker: null,
    certificates: [{ id: certificate, supersedes: null, final: true, itemId: `item-${pr}`, dir: `certificates/${certificate}`, commit: head }],
    ...over,
  };
}

const first = (): ClassState => stateOf(OLD, "85ca1f4a".padEnd(40, "0"), 2, "cert-2");
const second = (): ClassState => stateOf(NEW, "deb84546".padEnd(40, "0"), 6, "cert-6");

function summaryOnDisk(): GatekeeperSummary {
  return JSON.parse(readFileSync(join(gatekeeperDir(stateDir), "summary.json"), "utf8")) as GatekeeperSummary;
}

describe("class files are keyed by the full class name", () => {
  it("gives each name its own safe, collision-resistant file name", () => {
    expect(classStatePath(stateDir, OLD)).not.toBe(classStatePath(stateDir, NEW));
    expect(classFileStem(OLD)).toMatch(/^[A-Za-z0-9._-]+-[0-9a-f]{12}$/);
    // Names that differ only in case, or in characters the file name replaces, never share a file.
    expect(classFileStem("a.B").toLowerCase()).not.toBe(classFileStem("a.b").toLowerCase());
    expect(classFileStem("a$B")).not.toBe(classFileStem("a_B"));
  });

  it("keeps both classes, with their own head, branch, PR, sonar result and certificates, across a restart", () => {
    persistClassState(stateDir, "camp", first(), NOW);
    persistClassState(stateDir, "camp", second(), NOW);
    // The Gatekeeper is restarted: the same states are written again over the existing files.
    persistClassState(stateDir, "camp", first(), NOW);
    persistClassState(stateDir, "camp", second(), NOW);
    const summary = writeSummary(stateDir, "camp", NOW);

    expect(readdirSync(join(gatekeeperDir(stateDir), "classes"))).toHaveLength(2);
    expect(summary.schema).toBe(SUMMARY_SCHEMA);
    expect(summary.classes.map((c) => c.className)).toEqual([OLD, NEW]);
    for (const [entry, expected] of [[summary.classes[0], first()], [summary.classes[1], second()]] as const) {
      expect(entry).toMatchObject({
        class: "CreditCardValidator",
        className: expected.className,
        branch: expected.branch,
        head: expected.head,
        pr: expected.pr,
        sonar: expected.sonar,
        certificates: expected.certificates.map((c) => ({ id: c.id, current: true, supersedes: null })),
      });
    }
    expect(summaryOnDisk()).toEqual(summary);
  });

  it("sorts the summary by class name whatever order the states are written in", () => {
    persistClassState(stateDir, "camp", second(), NOW);
    persistClassState(stateDir, "camp", first(), NOW);
    expect(summaryOnDisk().classes.map((c) => c.className)).toEqual([OLD, NEW]);
  });
});

describe("files of an older campaign", () => {
  function writeLegacy(name: string, state: ClassState): string {
    const dir = join(gatekeeperDir(stateDir), "classes");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${name}.json`);
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
    return path;
  }

  it("still reads classes/<Simple>.json and does not touch it", () => {
    const path = writeLegacy("CreditCardValidator", second());
    const before = readFileSync(path, "utf8");
    expect(readClassStates(stateDir).map((s) => s.className)).toEqual([NEW]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(join(gatekeeperDir(stateDir), "classes"))).toEqual(["CreditCardValidator.json"]);
  });

  it("reads an old file that has no className", () => {
    const { className: _drop, ...rest } = second();
    writeLegacy("CreditCardValidator", rest as ClassState);
    expect(readClassStates(stateDir).map((s) => s.className)).toEqual(["CreditCardValidator"]);
  });

  it("prefers the new file when both describe the same className, and never merges different classNames", () => {
    const legacyPath = writeLegacy("CreditCardValidator", stateOf(NEW, "1".repeat(40), 6, "cert-old"));
    const before = readFileSync(legacyPath, "utf8");
    persistClassState(stateDir, "camp", second(), NOW);
    persistClassState(stateDir, "camp", first(), NOW);
    const states = readClassStates(stateDir);
    expect(states.map((s) => s.className)).toEqual([OLD, NEW]);
    expect(states[1]?.head).toBe(second().head);
    expect(summaryOnDisk().classes).toHaveLength(2);
    expect(readFileSync(legacyPath, "utf8")).toBe(before);
  });

  it("counts an old publish-attempts file only for an unambiguous class", () => {
    const dir = join(gatekeeperDir(stateDir), "publish-attempts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "CreditCardValidator.json"), JSON.stringify({ class: "CreditCardValidator", failures: 2 }));
    persistClassState(stateDir, "camp", second(), NOW);
    expect(publishFailures(stateDir, NEW)).toBe(2);
    expect(recordPublishFailure(stateDir, NEW, "403", NOW)).toBe(3);
    resetPublishFailures(stateDir, NEW);
    expect(publishFailures(stateDir, NEW)).toBe(0);
    expect(existsSync(join(dir, "CreditCardValidator.json"))).toBe(false);

    // With two classes sharing the simple name the old file cannot be attributed to either.
    writeFileSync(join(dir, "CreditCardValidator.json"), JSON.stringify({ class: "CreditCardValidator", failures: 2 }));
    persistClassState(stateDir, "camp", first(), NOW);
    expect(publishFailures(stateDir, NEW)).toBe(0);
    expect(publishFailures(stateDir, OLD)).toBe(0);
    expect(recordPublishFailure(stateDir, OLD, "403", NOW)).toBe(1);
    expect(publishFailures(stateDir, NEW)).toBe(0);
    expect(existsSync(join(dir, "CreditCardValidator.json"))).toBe(true);
  });
});

describe("--retry-class name resolution", () => {
  it("accepts a full class name and an unambiguous simple name", () => {
    persistClassState(stateDir, "camp", first(), NOW);
    persistClassState(stateDir, "camp", stateOf("org.example.Other", "c".repeat(40), 7, "cert-7"), NOW);
    expect(resolveClassState(stateDir, OLD, "--retry-class").className).toBe(OLD);
    expect(resolveClassState(stateDir, "Other", "--retry-class").className).toBe("org.example.Other");
  });

  it("refuses an ambiguous simple name and lists the full names", () => {
    persistClassState(stateDir, "camp", first(), NOW);
    persistClassState(stateDir, "camp", second(), NOW);
    expect(() => resolveClassState(stateDir, "CreditCardValidator", "--retry-class")).toThrow(GatekeeperError);
    expect(() => resolveClassState(stateDir, "CreditCardValidator", "--retry-class")).toThrow(new RegExp(`ambiguous.*${OLD}.*${NEW.replaceAll(".", "\\.")}`));
    expect(resolveClassState(stateDir, NEW, "--retry-class").pr?.number).toBe(6);
    expect(() => resolveClassState(stateDir, "Nope", "--retry-class")).toThrow(/no recorded state/);
  });
});

describe("the Gazette reads the summary with or without className", () => {
  const entry = { class: "CreditCardValidator", branch: "b", head: "h", pr: null, sonar: { status: "OK", analysisDate: null, url: null }, correctionRounds: 0, blocker: null, certificates: [] };

  it("accepts both shapes", () => {
    const parsed = parseGatekeeperSummary({ schema: SUMMARY_SCHEMA, classes: [entry, { ...entry, className: NEW }] });
    expect(parsed.state).toBe("present");
    if (parsed.state !== "present") return;
    expect(parsed.summary.classes.map((c) => c.qualifiedName)).toEqual([null, NEW]);
    expect(parsed.summary.classes.map((c) => c.className)).toEqual(["CreditCardValidator", "CreditCardValidator"]);
  });
});
