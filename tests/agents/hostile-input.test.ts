import { describe, expect, it } from "vitest";
import { modelKey } from "../../src/agents/auditor.js";
import { AgentRunError, parseJsonAnswer } from "../../src/agents/run-agent.js";
import { codeLikeLiterals, literalFactsOf, wrongChecksumWarnings } from "../../src/agents/triager.js";
import { parseTestBrief } from "../../src/contracts.js";
import { makeBrief, makeCluster } from "../helpers/agent-fixtures.js";

/** Long enough that a quadratic pattern needs minutes, short enough that a linear scan needs milliseconds. */
const HOSTILE_LENGTH = 200_000;
const TIME_BUDGET_MS = 2_000;

function within<T>(action: () => T): T {
  const started = performance.now();
  try {
    return action();
  } finally {
    expect(performance.now() - started).toBeLessThan(TIME_BUDGET_MS);
  }
}

describe("modelKey", () => {
  it("drops a context suffix and a date stamp", () => {
    expect(modelKey("Claude-Opus-4-5[1m]")).toBe("claude-opus-4-5");
    expect(modelKey("  claude-sonnet-5-20250929  ")).toBe("claude-sonnet-5");
    expect(modelKey("m[a][b]")).toBe("m[a]");
    expect(modelKey("m[a[b]")).toBe("m");
    expect(modelKey("m[a]]")).toBe("m[a]]");
    expect(modelKey("m]")).toBe("m]");
    expect(modelKey("]")).toBe("]");
    expect(modelKey("m-2025010")).toBe("m-2025010");
  });

  it("stays linear on a long run of opening brackets", () => {
    const hostile = "[".repeat(HOSTILE_LENGTH);
    expect(within(() => modelKey(hostile))).toBe(hostile);
    expect(within(() => modelKey(`${hostile}]`))).toBe("");
    expect(within(() => modelKey(`${hostile}x`))).toBe(hostile + "x");
  });
});

describe("parseJsonAnswer", () => {
  it("removes a code fence, with or without the json tag", () => {
    expect(parseJsonAnswer('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonAnswer('```\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonAnswer('  ```json {"a":1}```  ')).toEqual({ a: 1 });
    expect(parseJsonAnswer('{"a":1}')).toEqual({ a: 1 });
  });

  it("refuses an answer that is not JSON", () => {
    expect(() => parseJsonAnswer("```json\nnot json\n```")).toThrow(AgentRunError);
    expect(() => parseJsonAnswer("``` ```")).toThrow(AgentRunError);
  });

  it("stays linear on long blank runs inside and around a fence", () => {
    const blanks = " \n\t".repeat(HOSTILE_LENGTH / 3);
    expect(within(() => parseJsonAnswer(`\`\`\`json${blanks}{"a":1}${blanks}\`\`\``))).toEqual({ a: 1 });
    expect(() => within(() => parseJsonAnswer(`\`\`\`${blanks}x`))).toThrow(AgentRunError);
    expect(() => within(() => parseJsonAnswer(`\`\`\`${blanks}x${blanks}\`\`\``))).toThrow(AgentRunError);
  });
});

describe("Triager text scanning", () => {
  const RIGHT = "0306406152";
  const WRONG = "0306406153";

  it("trims quotes and dots from the ends of a token", () => {
    expect(codeLikeLiterals(`'''${RIGHT}.'.`)).toContain(RIGHT);
  });

  it("stays linear on a long run of quote characters", () => {
    const hostile = "\"'`.".repeat(HOSTILE_LENGTH / 4);
    const found = within(() => codeLikeLiterals(`${hostile}x ${hostile}`));
    expect(found.length).toBeLessThanOrEqual(12);
  });

  it("stays linear on a long run of capital letters when it splits words", () => {
    const parsed = parseTestBrief(
      makeBrief({
        suggestedCases: [{ input: WRONG, expected: "true", rationale: "A ten character code with a valid check digit that is accepted." }],
      }),
      makeCluster(),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const brief = { ...parsed.value, behaviorAtRisk: `${"A".repeat(HOSTILE_LENGTH)} ISBN check digit ${"AB".repeat(HOSTILE_LENGTH / 2)}` };
    const warnings = within(() => wrongChecksumWarnings(brief, makeCluster(), literalFactsOf(brief)));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`"${WRONG}"`);
  });

  it("splits camel case into words for the scheme match", () => {
    const parsed = parseTestBrief(
      makeBrief({
        suggestedCases: [{ input: WRONG, expected: "false", rationale: "Rejects codes that are too short after stripping." }],
        behaviorAtRisk: "TheISBNValidatorChecks digits.",
      }),
      makeCluster(),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const unrelatedCluster = { ...makeCluster(), className: "org.example.Widget", method: "accepts" };
    expect(wrongChecksumWarnings(parsed.value, unrelatedCluster, literalFactsOf(parsed.value))).toHaveLength(1);
  });
});
