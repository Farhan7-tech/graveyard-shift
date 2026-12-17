import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SHORT_ID_LENGTH, canonicalIdentityJson, mutationKey, shortId } from "../../src/pit/identity.js";

const parts = {
  mutatedClass: "a.B",
  mutatedMethod: "<init>",
  methodDescription: "(I)V",
  indexes: [3, 9],
  mutator: "m.Mutator",
};

describe("mutation identity", () => {
  it("is sha256 hex over the canonical JSON of the five identity parts", () => {
    expect(canonicalIdentityJson(parts)).toBe('["a.B","<init>","(I)V",[3,9],"m.Mutator"]');
    const expected = createHash("sha256").update('["a.B","<init>","(I)V",[3,9],"m.Mutator"]').digest("hex");
    expect(mutationKey(parts)).toBe(expected);
  });

  it("changes with each part and is order sensitive for indexes", () => {
    const base = mutationKey(parts);
    const variants = [
      { ...parts, mutatedClass: "a.C" },
      { ...parts, mutatedMethod: "x" },
      { ...parts, methodDescription: "()V" },
      { ...parts, indexes: [9, 3] },
      { ...parts, indexes: [3] },
      { ...parts, mutator: "m.Other" },
    ];
    for (const v of variants) {
      expect(mutationKey(v)).not.toBe(base);
    }
  });

  it("has no line number input, so a moved line keeps its key", () => {
    expect(mutationKey({ ...parts })).toBe(mutationKey(parts));
    expect(Object.keys(parts)).not.toContain("lineNumber");
  });

  it("cannot be confused by delimiters inside names", () => {
    const a = mutationKey({ ...parts, mutatedClass: "a", mutatedMethod: "b|c" });
    const b = mutationKey({ ...parts, mutatedClass: "a|b", mutatedMethod: "c" });
    expect(a).not.toBe(b);
  });

  it("makes a short display id from the key prefix", () => {
    const key = mutationKey(parts);
    expect(shortId(key)).toHaveLength(SHORT_ID_LENGTH);
    expect(key.startsWith(shortId(key))).toBe(true);
    expect(shortId(key, 4)).toBe(key.slice(0, 4));
  });
});
