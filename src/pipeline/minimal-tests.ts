/**
 * Which new test methods are pure ballast: they passed, but no newly killed mutation names them among its killing
 * tests. This is reported (verify event, campaign report, certificate) and never a reason to reject a test.
 */
import type { Candidate, VerifyVerdict } from "../contracts.js";
import { compareCodeUnits } from "../compare.js";
import { listTestMethods } from "../verify/candidate-policy.js";
import { isNewTestName } from "../verify/verifier.js";

const JUNIT_METHOD = /\[method:([A-Za-z_$][\w$]*)/;

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * The method a PIT killing-test name points at inside `testClass`, or null when the name does not show one. PIT writes
 * `pkg.Class.method(pkg.Class)`, `pkg.Class.method()` and the JUnit 5 form `[engine:..]/[class:pkg.Class]/[method:m()]`.
 */
export function killingMethodName(testName: string, testClass: string): string | null {
  const junit = JUNIT_METHOD.exec(testName)?.[1];
  if (junit !== undefined) return junit;
  const plain = new RegExp(String.raw`${escapeRegExp(testClass)}(?:\$[\w$]+)*\.([A-Za-z_$][\w$]*)`).exec(testName)?.[1];
  return plain ?? null;
}

/** Names of the test methods the candidate adds to the file it was built on (all of them for a new file). */
export function newTestMethodNames(candidate: Pick<Candidate, "content" | "previousContent">): string[] {
  const current = listTestMethods(candidate.content);
  if (current === null) return [];
  const earlier = candidate.previousContent === null ? [] : listTestMethods(candidate.previousContent);
  const earlierNames = new Set((earlier ?? []).map((m) => m.name));
  return [...new Set(current.map((m) => m.name).filter((name) => !earlierNames.has(name)))].sort(compareCodeUnits);
}

/**
 * New test methods named by no killing test of any mutation the new test newly killed, sorted. When a killing test of
 * the new class cannot be traced to a method, nothing can be concluded and the list is empty: a method is never
 * called ballast on a guess.
 */
export function nonKillingTests(candidate: Pick<Candidate, "content" | "previousContent">, verdict: VerifyVerdict, testClass: string): string[] {
  const killing = new Set<string>();
  for (const outcome of verdict.mutations) {
    if (!outcome.killedByNewTest) continue;
    for (const test of outcome.killingTests.filter((t) => isNewTestName(t, testClass))) {
      const method = killingMethodName(test, testClass);
      if (method === null) return [];
      killing.add(method);
    }
  }
  return newTestMethodNames(candidate).filter((name) => !killing.has(name));
}
