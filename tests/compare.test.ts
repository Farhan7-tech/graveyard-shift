import { describe, expect, it } from "vitest";
import { compareCodeUnits } from "../src/compare.js";

describe("compareCodeUnits", () => {
  it("returns -1, 0 and 1", () => {
    expect(compareCodeUnits("a", "b")).toBe(-1);
    expect(compareCodeUnits("b", "a")).toBe(1);
    expect(compareCodeUnits("a", "a")).toBe(0);
  });

  it("orders by code unit: uppercase before lowercase, accents after ASCII, a prefix before its extension", () => {
    expect(["é", "b", "B", "a", "ab", "A"].sort(compareCodeUnits)).toEqual(["A", "B", "a", "ab", "b", "é"]);
  });

  it("agrees with the default sort", () => {
    const words = ["wi_b", "wi_A", "wi_a", "Zed", "zed", "10", "9", ""];
    expect([...words].sort(compareCodeUnits)).toEqual([...words].sort());
  });
});
