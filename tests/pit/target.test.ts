import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TargetConfigError, parseTargetConfig } from "../../src/pit/target.js";

const raw = (): Record<string, unknown> =>
  JSON.parse(readFileSync("config/target.json", "utf8")) as Record<string, unknown>;

describe("config/target.json", () => {
  it("holds the pinned target", () => {
    const c = parseTargetConfig(raw());
    expect(c).toMatchObject({
      repository: "https://github.com/Farhan7-tech/commons-validator",
      upstream: "https://github.com/apache/commons-validator",
      baseCommit: "75d197070fe8e640b02518065ca4d2ee997df575",
      pitVersion: "1.31.0",
      pitJunit5PluginVersion: "1.2.3",
      commonsTextVersion: "1.14.0",
      threads: 4,
      fullMutationMatrix: true,
      mutators: "DEFAULTS",
      targetTests: "org.apache.commons.validator.routines.*",
    });
    expect(c.targetClasses).toEqual([
      "org.apache.commons.validator.routines.checkdigit.*",
      ...[
        "ISBNValidator",
        "ISSNValidator",
        "ISINValidator",
        "IBANValidator",
        "CodeValidator",
        "CreditCardValidator",
        "InetAddressValidator",
      ].map((n) => `org.apache.commons.validator.routines.${n}`),
    ]);
  });
});

describe("parseTargetConfig", () => {
  it.each([
    ["a non-object", []],
    ["an unknown key", { ...raw(), extra: 1 }],
    ["a short commit", { ...raw(), baseCommit: "75d1970" }],
    ["an upper-case commit", { ...raw(), baseCommit: "75D197070FE8E640B02518065CA4D2EE997DF575".padEnd(40, "A") }],
    ["a non-https repository", { ...raw(), repository: "git@github.com:a/b.git" }],
    ["zero threads", { ...raw(), threads: 0 }],
    ["string threads", { ...raw(), threads: "4" }],
    ["a non-boolean matrix flag", { ...raw(), fullMutationMatrix: "true" }],
    ["a bad version", { ...raw(), pitVersion: "1.31.0-SNAPSHOT" }],
    ["no target classes", { ...raw(), targetClasses: [] }],
    ["a class pattern with a comma", { ...raw(), targetClasses: ["a.B,c.D"] }],
    ["a duplicate class", { ...raw(), targetClasses: ["a.B", "a.B"] }],
    ["a padded string", { ...raw(), mutators: " DEFAULTS" }],
    ["a missing key", Object.fromEntries(Object.entries(raw()).filter(([k]) => k !== "targetTests"))],
  ])("rejects %s", (_label, value) => {
    expect(() => parseTargetConfig(value)).toThrow(TargetConfigError);
  });
});
