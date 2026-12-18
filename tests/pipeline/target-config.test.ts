import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTargetConfigName, DEFAULT_TARGET_CONFIG, readTargetConfig, repositoryRoot, verifierEvidenceName } from "../../src/pipeline/config.js";
import { checkTargetConfigPin, CREW_CONFIG_FILE, readCrewConfig } from "../../src/pipeline/crew-config.js";
import { main as crewMain } from "../../src/pipeline/crew-cli.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { makeHarness } from "./harness.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let dir: string;
beforeEach(() => {
  dir = makeTempDir("target-config");
});
afterEach(() => removeDir(dir));

const REF = { name: "target.json", sha256: "a".repeat(64) };

describe("the target configuration of a campaign", () => {
  it("keeps config/target.json as it is and adds the whole-library configuration next to it", () => {
    const root = repositoryRoot();
    const normal = readTargetConfig(root);
    const campaign = readTargetConfig(root, "target-campaign.json");
    expect(normal.ref.name).toBe(DEFAULT_TARGET_CONFIG);
    expect(normal.target.targetClasses).toContain("org.apache.commons.validator.routines.ISBNValidator");
    expect(normal.target.targetTests).toBe("org.apache.commons.validator.routines.*");
    expect(campaign.target.targetClasses).toEqual(["org.apache.commons.validator.*"]);
    expect(campaign.target.targetTests).toBe("org.apache.commons.validator.*");
    // Everything else is the same: same base commit, tools, threads and fork.
    expect({ ...campaign.target, targetClasses: [], targetTests: "" }).toEqual({ ...normal.target, targetClasses: [], targetTests: "" });
    expect(campaign.ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(campaign.ref.sha256).not.toBe(normal.ref.sha256);
    expect(readTargetConfig(root, "target-campaign.json").ref).toEqual(campaign.ref);
  });

  it("takes a file name inside config/ and never a path", () => {
    for (const name of ["target.json", "target-campaign.json", "a_b-1.json"]) expect(checkTargetConfigName(name)).toBe(name);
    for (const bad of ["../target.json", "config/target.json", "a/b.json", "..\\target.json", "target.json ", "target", "target.txt", ".json", "-x.json", "a..json", "/etc/passwd", "C:\\x.json", ""]) {
      expect(() => checkTargetConfigName(bad), bad).toThrow(/--target-config/);
    }
    expect(() => readTargetConfig(repositoryRoot(), "missing.json")).toThrow(/does not exist/);
  });

  it("keeps the default verifier evidence file and gives any other configuration its own", () => {
    expect(verifierEvidenceName("target.json")).toBe("verifier-image.json");
    expect(verifierEvidenceName("target-campaign.json")).toBe("verifier-image.target-campaign.json");
  });

  it("pins the name and the content: a started campaign refuses anything else", () => {
    expect(() => checkTargetConfigPin(null, REF, false)).not.toThrow();
    expect(() => checkTargetConfigPin(null, { name: "target-campaign.json", sha256: "b".repeat(64) }, false)).not.toThrow();
    // Started before the configuration was recorded: it ran on target.json.
    expect(() => checkTargetConfigPin(null, REF, true)).not.toThrow();
    expect(() => checkTargetConfigPin(null, { name: "target-campaign.json", sha256: "b".repeat(64) }, true)).toThrow(/before its target configuration was recorded/);
    expect(() => checkTargetConfigPin(REF, REF, true)).not.toThrow();
    expect(() => checkTargetConfigPin(REF, { name: "target-campaign.json", sha256: "b".repeat(64) }, true)).toThrow(/pinned to --target-config target.json/);
    expect(() => checkTargetConfigPin(REF, { ...REF, sha256: "c".repeat(64) }, true)).toThrow(/changed since this campaign started/);
  });

  it("records the chosen configuration in crew-config.json and refuses a later start with another one", async () => {
    const h = makeHarness(dir);
    await h.run({ limit: 1, limitUsd: 9, finishReserveUsd: 1 });
    const file = JSON.parse(readFileSync(join(h.stateDir, CREW_CONFIG_FILE), "utf8")) as Record<string, unknown>;
    expect(file["targetConfig"]).toEqual(REF);
    expect(readCrewConfig(h.stateDir)?.targetConfig).toEqual(REF);

    const fixed = h.options().fixed;
    if (fixed === undefined) throw new Error("the harness has no fixed inputs");
    const campaign = { ...fixed, targetConfig: { name: "target-campaign.json", sha256: "b".repeat(64) } };
    await expect(h.run({ limit: 1, limitUsd: 9, fixed: campaign })).rejects.toThrow(/pinned to --target-config target.json/);
    await expect(h.run({ limit: 1, limitUsd: 9, fixed: { ...fixed, targetConfig: { ...REF, sha256: "c".repeat(64) } } })).rejects.toThrow(/changed since this campaign started/);
    expect(readCrewConfig(h.stateDir)?.targetConfig).toEqual(REF);
  });

  it("crew run refuses a --target-config that is a path before it starts anything", async () => {
    const out: string[] = [];
    const code = await crewMain(
      ["run", "--campaign", "c1", "--state", "s", "--target", "t", "--baseline", "fresh", "--limit-usd", "5", "--target-config", "../config/target.json"],
      { out: (t) => out.push(t), err: (t) => out.push(t) },
      { GRAVEYARD_WORK_ROOT: join(dir, "work") },
    );
    expect(code).toBe(2);
    expect(out.join("")).toContain("--target-config must be the name of a .json file inside config/");
  });
});
