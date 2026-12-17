import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex, threadId, workItemId } from "../src/store/ids.js";

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}',
    );
  });

  it("orders keys by code unit, not by locale (uppercase before lowercase, accents last)", () => {
    expect(canonicalJson({ é: 3, a: 2, B: 1 })).toBe('{"B":1,"a":2,"é":3}');
    expect(sha256Hex(canonicalJson({ é: 3, a: 2, B: 1 }))).toBe(
      "2136c33de8383fe7ea0adb1dd239bdbb63f163980976307b4ddbbe52c3e7d558",
    );
  });

  it("gives equal text for equal values built in a different key order", () => {
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });
});

describe("workItemId", () => {
  it("is wi_ plus 16 hex characters", () => {
    expect(workItemId("camp", "key")).toMatch(/^wi_[0-9a-f]{16}$/);
  });

  it("always gives the same id for the same campaign and key", () => {
    expect(workItemId("camp", "key")).toBe(workItemId("camp", "key"));
  });

  it("matches the documented derivation", () => {
    const expected = `wi_${sha256Hex('{"campaign":"camp","key":"key"}').slice(0, 16)}`;
    expect(workItemId("camp", "key")).toBe(expected);
  });

  it("keeps the ids that existing ledgers hold (fixed known values)", () => {
    expect(workItemId("camp", "key")).toBe("wi_5273c0efbe1d3706");
    expect(workItemId("c1", "item-1")).toBe("wi_dce3fe9db0684079");
  });

  it("differs when the campaign or the key differs", () => {
    const base = workItemId("camp", "key");
    expect(workItemId("camp2", "key")).not.toBe(base);
    expect(workItemId("camp", "key2")).not.toBe(base);
  });

  it("does not confuse a campaign and key that concatenate to the same text", () => {
    expect(workItemId("ab", "c")).not.toBe(workItemId("a", "bc"));
  });
});

describe("threadId", () => {
  it("is campaign:item", () => {
    expect(threadId("camp", "wi_0123456789abcdef")).toBe("camp:wi_0123456789abcdef");
  });
});
