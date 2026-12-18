import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { Cluster, SourceDoc, SourceKind, TestBrief } from "../../src/contracts.js";
import { sha256Hex } from "../../src/sources/config.js";

export type ScriptStep = ModelResponse | Error | ((request: ModelRequest, index: number) => ModelResponse | Error);

/** A provider that plays back a fixed script, one step per model call, and keeps every request it saw. */
export class ScriptedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly billing = "free" as const;
  readonly requests: ModelRequest[] = [];
  readonly #steps: readonly ScriptStep[];
  readonly #repeatLast: boolean;

  constructor(
    readonly id: string,
    steps: readonly ScriptStep[],
    repeatLast = false,
  ) {
    this.#steps = steps;
    this.#repeatLast = repeatLast;
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    try {
      return Promise.resolve(this.#next(request));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #next(request: ModelRequest): ModelResponse {
    const index = this.requests.length;
    this.requests.push(request);
    const raw = this.#steps[this.#repeatLast ? Math.min(index, this.#steps.length - 1) : index];
    if (raw === undefined) throw new Error(`The script has no step for model call ${index + 1}.`);
    const step = typeof raw === "function" ? raw(request, index) : raw;
    if (step instanceof Error) throw step;
    return step;
  }
}

export const toolTurn = (model: string, name: string, args: JsonObject, id = `call-${name}`): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name, arguments: args }],
  metadata: { servedModels: [model] },
});

export const finalTurn = (model: string, answer: unknown): ModelResponse => ({
  content: typeof answer === "string" ? answer : JSON.stringify(answer),
  metadata: { servedModels: [model] },
});

export function makeCluster(): Cluster {
  const base = {
    className: "org.apache.commons.validator.routines.ISBNValidator",
    method: "isValid",
    descriptor: "(Ljava/lang/String;)Z",
    baselineStatus: "SURVIVED" as const,
  };
  return {
    id: "cluster-1",
    className: base.className,
    method: base.method,
    descriptor: base.descriptor,
    mutations: [
      { ...base, key: "m1", displayId: "ISBNValidator:isValid:L40", indexes: [3], mutator: "NEGATE_CONDITIONALS", line: 40, description: "negated conditional" },
      { ...base, key: "m2", displayId: "ISBNValidator:isValid:L41", indexes: [7], mutator: "RETURN_VALS", line: 41, description: "replaced return value with false" },
    ],
  };
}

export function makeDoc(id: string, kind: SourceKind, text: string): SourceDoc {
  return { id, kind, title: `title of ${id}`, location: `path/${id}`, revision: "rev-1", sha256: sha256Hex(text), text };
}

export const JAVADOC_TEXT = [
  "Javadoc of public boolean isValid(final String code)",
  "Validate an ISBN-10 or ISBN-13 code, returning true only when the check digit is correct.",
  "",
  "Javadoc of public String validate(final String code)",
  "Returns the code converted to ISBN-13, or null when it is invalid.",
].join("\n");

export const REFERENCE_TEXT = "An ISBN-10 check digit is chosen so the weighted sum of the ten digits is divisible by eleven.\nThe letter X stands for ten.\n";

export function makeDocs(): SourceDoc[] {
  return [
    makeDoc("implementation-ISBNValidator", "implementation", "public boolean isValid(final String code) {\n    return code != null;\n}\n"),
    makeDoc("javadoc-ISBNValidator", "javadoc", JAVADOC_TEXT),
    makeDoc("comments-ISBNValidator", "source-comment", "strip hyphens before checking the digits"),
    makeDoc("test-ISBNValidatorTest", "established-test", 'assertTrue(validator.isValid("0306406152"));\nassertFalse(validator.isValid("0306406153"));\n'),
    makeDoc("reference-wiki-isbn", "specification", REFERENCE_TEXT),
  ];
}

export function makeBrief(over: Partial<Record<keyof TestBrief, unknown>> = {}): Record<string, unknown> {
  return {
    clusterId: "cluster-1",
    decision: "write",
    deferReason: null,
    behaviorAtRisk: "A code with a wrong check digit must be rejected.",
    contract: [
      { sourceId: "javadoc-ISBNValidator", quote: "returning true only when the check digit is correct", location: "isValid Javadoc" },
    ],
    mutationAssessments: [
      { key: "m1", assessment: "distinguishable", reason: "a wrong check digit flips the result" },
      { key: "m2", assessment: "distinguishable", reason: "a valid code must give true" },
    ],
    suggestedCases: [{ input: "0306406153", expected: "false", rationale: "only the check digit is wrong" }],
    ...over,
  };
}
