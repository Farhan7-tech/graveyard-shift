import { describe, expect, it } from "vitest";
import { extractSettingsSections, tableHeaderName } from "../../src/writer/tirion-writer.js";

describe("tableHeaderName", () => {
  it("reads table and array-of-tables headers with their comments", () => {
    expect(tableHeaderName("[roles]")).toBe("roles");
    expect(tableHeaderName("  [ model_profiles.a ]  # note")).toBe("model_profiles.a");
    expect(tableHeaderName("[[roles.list]]")).toBe("roles.list");
    expect(tableHeaderName('["quoted.name"]')).toBe('"quoted.name"');
  });

  it("rejects lines that are not table headers", () => {
    for (const line of ["", "key = 1", "[]", "[open", "[a] trailing", "[a]]]", "# [a]"]) {
      expect(tableHeaderName(line), line).toBeNull();
    }
  });

  it("answers a very long hostile line in linear time", () => {
    const started = Date.now();
    const lines = [
      "[" + " ".repeat(200_000) + "x" + " ".repeat(200_000),
      "[" + " ".repeat(200_000) + "x" + " ".repeat(200_000) + "] y",
      "[[" + "a ".repeat(100_000) + "]] " + " ".repeat(200_000) + "x",
      " ".repeat(300_000) + "[a",
    ];
    for (const line of lines) {
      tableHeaderName(line);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("still extracts the wanted sections", () => {
    const toml = ["schema_version = 3", "[tui]", "x = 1", "[roles]", "a = 1", "[model_profiles.m]", "[provider_profiles]"].join("\n");
    expect(extractSettingsSections(toml)).toBe(["schema_version = 3", "[roles]", "a = 1", "[model_profiles.m]", "[provider_profiles]"].join("\n"));
  });
});
