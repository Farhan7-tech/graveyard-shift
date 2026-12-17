import type { MutationStatus } from "../../src/pit/parse.js";

export interface MutationFixture {
  status?: string;
  detected?: string;
  numberOfTestsRun?: string;
  sourceFile?: string;
  mutatedClass?: string;
  mutatedMethod?: string;
  methodDescription?: string;
  lineNumber?: string;
  mutator?: string;
  indexes?: readonly string[];
  blocks?: readonly string[];
  killingTests?: string;
  succeedingTests?: string;
  description?: string;
  /** Raw XML placed before the closing tag, for unknown elements. */
  extra?: string;
}

const BOUNDARY = "org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator";
const NEGATE = "org.pitest.mutationtest.engine.gregor.mutators.NegateConditionalsMutator";
const MATH = "org.pitest.mutationtest.engine.gregor.mutators.MathMutator";
const VOID_CALL = "org.pitest.mutationtest.engine.gregor.mutators.VoidMethodCallMutator";
const BOOLEAN_TRUE = "org.pitest.mutationtest.engine.gregor.mutators.returns.BooleanTrueReturnValsMutator";

export const MUTATORS = { BOUNDARY, NEGATE, MATH, VOID_CALL, BOOLEAN_TRUE } as const;

export function mutationXml(f: MutationFixture = {}): string {
  const indexes = (f.indexes ?? ["5"]).map((i) => `<index>${i}</index>`).join("");
  const blocks = (f.blocks ?? ["1"]).map((b) => `<block>${b}</block>`).join("");
  return [
    `<mutation detected='${f.detected ?? "true"}' status='${f.status ?? "KILLED"}' numberOfTestsRun='${f.numberOfTestsRun ?? "12"}'>`,
    `<sourceFile>${f.sourceFile ?? "ISBNValidator.java"}</sourceFile>`,
    `<mutatedClass>${f.mutatedClass ?? "org.apache.commons.validator.routines.ISBNValidator"}</mutatedClass>`,
    `<mutatedMethod>${f.mutatedMethod ?? "validate"}</mutatedMethod>`,
    `<methodDescription>${f.methodDescription ?? "(Ljava/lang/String;)Z"}</methodDescription>`,
    `<lineNumber>${f.lineNumber ?? "42"}</lineNumber>`,
    `<mutator>${f.mutator ?? BOUNDARY}</mutator>`,
    `<indexes>${indexes}</indexes>`,
    `<blocks>${blocks}</blocks>`,
    `<killingTests>${f.killingTests ?? "a.T.one(a.T)|a.T.two(a.T)"}</killingTests>`,
    `<succeedingTests>${f.succeedingTests ?? ""}</succeedingTests>`,
    `<description>${f.description ?? "changed conditional boundary"}</description>`,
    f.extra ?? "",
    `</mutation>`,
  ].join("");
}

export function reportXml(mutations: readonly string[], attributes = " partial='true'"): string {
  return `<?xml version='1.0' encoding='UTF-8'?>\n<mutations${attributes}>\n${mutations.join("\n")}\n</mutations>\n`;
}

/** Same field set as mutationXml but with a field removed. */
export function withoutField(xml: string, field: string): string {
  const pattern = new RegExp(`<${field}>.*?</${field}>|<${field}/>`);
  if (!pattern.test(xml)) {
    throw new Error(`fixture has no <${field}>`);
  }
  return xml.replace(pattern, "");
}

export const ALL_STATUSES: readonly MutationStatus[] = [
  "KILLED",
  "SURVIVED",
  "NO_COVERAGE",
  "TIMED_OUT",
  "NON_VIABLE",
  "MEMORY_ERROR",
  "RUN_ERROR",
  "NOT_STARTED",
  "STARTED",
];
