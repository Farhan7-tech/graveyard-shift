/**
 * Reading the name of a killing test as PIT reports it. Kept apart from the verifier and from the minimal-tests
 * report so that both can use it without importing each other.
 */

const JUNIT_METHOD = /\[(?:method|test-template):([A-Za-z_$][\w$]*)/;

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * The method a PIT killing-test name points at inside `testClass`, or null when the name does not show one. PIT writes
 * `pkg.Class.method(pkg.Class)`, `pkg.Class.method()` and the JUnit 5 form `[engine:..]/[class:pkg.Class]/[method:m()]`
 * (`[test-template:m(int)]` for parameterized and repeated tests).
 */
export function killingMethodName(testName: string, testClass: string): string | null {
  const junit = JUNIT_METHOD.exec(testName)?.[1];
  if (junit !== undefined) return junit;
  const plain = new RegExp(String.raw`${escapeRegExp(testClass)}(?:\$[\w$]+)*\.([A-Za-z_$][\w$]*)`).exec(testName)?.[1];
  return plain ?? null;
}
