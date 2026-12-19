import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSourcesConfig, sha256Hex, type SourcesLock } from "../../src/sources/config.js";
import { SourceIntegrityError, buildCorpus, createGitReader, verifyQuote, type GitReader } from "../../src/sources/corpus.js";
import { addCommit, git, makeRepo, makeTempDir, removeDir } from "../helpers/fixture.js";

const COMMIT = "a".repeat(40);
const CLASS = "org.apache.commons.validator.routines.ISBNValidator";
const MAIN = "src/main/java/org/apache/commons/validator/routines/ISBNValidator.java";
const TEST_DIR = "src/test/java/org/apache/commons/validator/routines";

const SOURCE = `package org.apache.commons.validator.routines;

/**
 * ISBN-10 and ISBN-13 Code Validator.
 */
public class ISBNValidator {
    // keep the hyphens out before checking
    public boolean isValid(final String code) {
        return code != null;
    }
}
`;

function fakeGit(files: Record<string, string>): GitReader {
  return {
    show: async (path) => files[path] ?? null,
    list: async (directory) => Object.keys(files).filter((p) => p.startsWith(`${directory}/`) && !p.slice(directory.length + 1).includes("/")),
  };
}

const config = parseSourcesConfig({
  version: 1,
  userAgent: "agent/1",
  sources: [
    { id: "wiki-isbn", title: "ISBN", type: "wikipedia", page: "ISBN", url: null, license: "L", appliesTo: ["ISBNValidator"] },
    { id: "wiki-ipv6", title: "IPv6", type: "wikipedia", page: "IPv6", url: null, license: "L", appliesTo: ["InetAddressValidator"] },
  ],
});

vi.setConfig({ testTimeout: 60_000 });

describe("buildCorpus", () => {
  let root: string;
  const refText = "An ISBN has ten or thirteen digits.\n";
  const lock: SourcesLock = {
    version: 1,
    sources: [
      { id: "wiki-isbn", url: "https://en.wikipedia.org/w/index.php?title=ISBN&oldid=9", revision: "9", retrievedAt: "2025-01-01T00:00:00.000Z", sha256: sha256Hex(refText), license: "L", bytes: refText.length },
    ],
  };
  const files = {
    [MAIN]: SOURCE,
    [`${TEST_DIR}/ISBNValidatorTest.java`]: "class ISBNValidatorTest { }",
    [`${TEST_DIR}/ISBNValidatorOtherTest.java`]: "class ISBNValidatorOtherTest { }",
    [`${TEST_DIR}/ISSNValidatorTest.java`]: "class ISSNValidatorTest { }",
    [`${TEST_DIR}/ISBNHelper.java`]: "class ISBNHelper { }",
  };

  beforeEach(() => {
    root = makeTempDir("corpus");
    mkdirSync(join(root, "sources"), { recursive: true });
    writeFileSync(join(root, "sources", "wiki-isbn.txt"), refText);
  });
  afterEach(() => removeDir(root));

  const settings = (over: Partial<Parameters<typeof buildCorpus>[0]> = {}): Parameters<typeof buildCorpus>[0] => ({
    className: CLASS,
    baseCommit: COMMIT,
    git: fakeGit(files),
    workRoot: root,
    config,
    lock,
    ...over,
  });

  it("builds implementation, javadoc, comment, test and reference docs of the right kinds", async () => {
    const { docs, missingReferences } = await buildCorpus(settings());
    expect(missingReferences).toEqual([]);
    expect(docs.map((d) => [d.id, d.kind])).toEqual([
      ["implementation-ISBNValidator", "implementation"],
      ["javadoc-ISBNValidator", "javadoc"],
      ["comments-ISBNValidator", "source-comment"],
      ["test-ISBNValidatorOtherTest", "established-test"],
      ["test-ISBNValidatorTest", "established-test"],
      ["reference-wiki-isbn", "specification"],
    ]);
    const impl = docs[0];
    expect(impl).toMatchObject({ location: MAIN, revision: COMMIT, text: SOURCE });
    expect(impl?.sha256).toBe(sha256Hex(SOURCE));
    expect(docs.at(-1)).toMatchObject({ revision: "9", location: lock.sources[0]?.url });
  });

  it("makes quotes from each doc verifiable", async () => {
    const { docs } = await buildCorpus(settings());
    const javadoc = docs.find((d) => d.kind === "javadoc");
    const comment = docs.find((d) => d.kind === "source-comment");
    expect(javadoc && verifyQuote(javadoc, "ISBN-10 and ISBN-13 Code Validator")).not.toBeNull();
    expect(comment && verifyQuote(comment, "keep the hyphens out before checking")).not.toBeNull();
  });

  it("refuses a reference whose text no longer matches the lock", async () => {
    writeFileSync(join(root, "sources", "wiki-isbn.txt"), "edited text\n");
    await expect(buildCorpus(settings())).rejects.toThrow(SourceIntegrityError);
    await expect(buildCorpus(settings({ allowMissingReferences: true }))).rejects.toThrow(/locked sha256/);
  });

  it("fails on a reference that was never fetched unless told to skip it", async () => {
    await expect(buildCorpus(settings({ lock: { version: 1, sources: [] } }))).rejects.toThrow(/lock/);
    const corpus = await buildCorpus(settings({ lock: { version: 1, sources: [] }, allowMissingReferences: true }));
    expect(corpus.missingReferences).toEqual(["wiki-isbn"]);
    expect(corpus.docs.some((d) => d.kind === "specification")).toBe(false);
  });

  it("fails when the class source does not exist at the commit", async () => {
    await expect(buildCorpus(settings({ git: fakeGit({}) }))).rejects.toThrow(/does not exist/);
  });

  it("refuses a class name or commit that is not well formed", async () => {
    await expect(buildCorpus(settings({ className: "a/../b" }))).rejects.toThrow(SourceIntegrityError);
    await expect(buildCorpus(settings({ baseCommit: "main" }))).rejects.toThrow(SourceIntegrityError);
    expect(() => createGitReader(root, "HEAD")).toThrow(SourceIntegrityError);
  });

  it("does not use a reference for a class it does not apply to", async () => {
    const other = { ...files, [MAIN.replace("ISBNValidator", "InetAddressValidator")]: "public class InetAddressValidator { }" };
    const { docs, missingReferences } = await buildCorpus(
      settings({ className: "org.apache.commons.validator.routines.InetAddressValidator", git: fakeGit(other), allowMissingReferences: true }),
    );
    expect(docs.some((d) => d.id === "reference-wiki-isbn")).toBe(false);
    expect(missingReferences).toEqual(["wiki-ipv6"]);
  });
});

describe("createGitReader on a real repository", () => {
  let repo: string;
  beforeEach(() => {
    repo = makeTempDir("gitcorpus");
  });
  afterEach(() => removeDir(repo));

  it("shows pinned file content even after the work tree changes, and lists a directory", async () => {
    const first = makeRepo(repo);
    mkdirSync(join(repo, "src", "main", "java", "p"), { recursive: true });
    writeFileSync(join(repo, "src", "main", "java", "p", "A.java"), "class A { /* v1 */ }");
    git(repo, ["add", "."]);
    git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "add A"]);
    const pinned = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "src", "main", "java", "p", "A.java"), "class A { /* v2 */ }");
    git(repo, ["add", "."]);
    git(repo, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "change A"]);
    addCommit(repo, "later.txt");

    const reader = createGitReader(repo, pinned);
    expect(await reader.show("src/main/java/p/A.java")).toBe("class A { /* v1 */ }");
    expect(await reader.show("src/main/java/p/Missing.java")).toBeNull();
    expect(await reader.list("src/main/java/p")).toEqual(["src/main/java/p/A.java"]);
    expect(await createGitReader(repo, first).show("src/main/java/p/A.java")).toBeNull();
  }, 60_000);
});
