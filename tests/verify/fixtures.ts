import { createHash } from "node:crypto";
import type { Candidate } from "../../src/contracts.js";
import { CANONICAL_LICENSE_HEADER, type BaseTreeView } from "../../src/verify/candidate-policy.js";

export const PACKAGE = "org.apache.commons.validator.routines";
export const SUBJECT = "ISBNValidator";
export const CLASS_NAME = `${PACKAGE}.${SUBJECT}`;
export const TEST_CLASS_NAME = `${SUBJECT}GraveyardTest`;
export const TEST_CLASS_FQN = `${PACKAGE}.${TEST_CLASS_NAME}`;
export const TEST_PATH = `src/test/java/${PACKAGE.replaceAll(".", "/")}/${TEST_CLASS_NAME}.java`;
export const BASE_COMMIT = "a".repeat(40);

export const DEFAULT_IMPORTS = [
  "import static org.junit.jupiter.api.Assertions.assertEquals;",
  "import static org.junit.jupiter.api.Assertions.assertTrue;",
  "",
  "import org.junit.jupiter.api.Test;",
].join("\n");

export const FIRST_METHOD = [
  "    @Test",
  "    void firstCase() {",
  "        assertTrue(ISBNValidator.getInstance().isValid(\"0306406152\"));",
  "    }",
].join("\n");

export const SECOND_METHOD = [
  "    @Test",
  "    void secondCase() {",
  "        assertEquals(\"x\", \"x\".concat(\"\"));",
  "    }",
].join("\n");

export interface SourceParts {
  header?: string;
  packageName?: string;
  imports?: string;
  className?: string;
  members?: string;
}

/** A complete, acceptable test file; each part can be replaced to build a rejected variant. */
export function javaSource(parts: SourceParts = {}): string {
  return [
    parts.header ?? CANONICAL_LICENSE_HEADER,
    `package ${parts.packageName ?? PACKAGE};`,
    "",
    parts.imports ?? DEFAULT_IMPORTS,
    "",
    `public class ${parts.className ?? TEST_CLASS_NAME} {`,
    "",
    parts.members ?? FIRST_METHOD,
    "}",
    "",
  ].join("\n");
}

/** A test method whose body is `body`, with one real assertion before it so only the body decides the verdict. */
export function methodWith(body: string, name = "firstCase", annotation = "@Test"): string {
  return [`    ${annotation}`, `    void ${name}() {`, ...body.split("\n").map((l) => `        ${l}`), "        assertEquals(1, 1 + 0);", "    }"].join("\n");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function candidateOf(content: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    clusterId: "cluster-1",
    className: CLASS_NAME,
    testPath: TEST_PATH,
    testClassName: TEST_CLASS_NAME,
    content,
    contentSha256: sha256(content),
    baseCommit: BASE_COMMIT,
    previousContent: null,
    round: 1,
    tirionSessionId: "session-1",
    ...overrides,
  };
}

export function emptyBase(files: Record<string, string> = {}): BaseTreeView {
  return { read: (path) => files[path] ?? null };
}
