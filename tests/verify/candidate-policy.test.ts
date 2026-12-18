import { describe, expect, it } from "vitest";
import {
  argumentRanges,
  checkCandidate,
  extractAssertions,
  findUnicodeEscape,
  listTestMethods,
  packageAllowed,
  packageOfName,
  parseJava,
  parseTestPath,
  testClassFqn,
  tokenizeJava,
} from "../../src/verify/candidate-policy.js";
import {
  candidateOf,
  CLASS_NAME,
  DEFAULT_IMPORTS,
  emptyBase,
  FIRST_METHOD,
  javaSource,
  methodWith,
  PACKAGE,
  SECOND_METHOD,
  TEST_CLASS_FQN,
  TEST_CLASS_NAME,
  TEST_PATH,
} from "./fixtures.js";

function rulesFor(source: string, overrides = {}, base = emptyBase()): string[] {
  return checkCandidate(candidateOf(source, overrides), base).findings.map((f) => f.rule);
}

/** Built from parts so that this file holds nothing that looks like a SonarQube token. */
const SONAR_PROJECT_PREFIX = ["sq", "p_"].join("");
const SONAR_USER_PREFIX = ["sq", "u_"].join("");

function rulesForBody(body: string): string[] {
  return rulesFor(javaSource({ members: methodWith(body) }));
}

describe("tokenizer", () => {
  it("separates comments and string literals from code", () => {
    const result = tokenizeJava('int a = 1; // Thread.sleep(1)\n/* System.exit(1) */ String s = "Thread.sleep(2) // not a comment";');
    expect(result.error).toBeNull();
    expect(result.tokens.map((t) => t.text)).toContain("String");
    expect(result.tokens.filter((t) => t.text === "Thread")).toHaveLength(0);
    expect(result.comments).toHaveLength(2);
    expect(result.tokens.find((t) => t.kind === "string")?.text).toBe('"Thread.sleep(2) // not a comment"');
  });

  it("handles escapes, text blocks, char literals and numbers", () => {
    const source = 'String a = "q\\"uote"; char c = \'\\\'\'; double d = 1.5e-3; long h = 0xFFL; String t = """\n  "quoted" \\""" still\n  """;';
    const result = tokenizeJava(source);
    expect(result.error).toBeNull();
    expect(result.tokens.filter((t) => t.kind === "string")).toHaveLength(2);
    expect(result.tokens.find((t) => t.text === "1.5e-3")?.kind).toBe("number");
    expect(result.tokens.find((t) => t.text === "0xFFL")?.kind).toBe("number");
  });

  it("tracks lines across comments and text blocks", () => {
    const result = tokenizeJava('/* a\nb */\nint x;\nString t = """\nx\n""";\nint y;');
    expect(result.tokens.find((t) => t.text === "x" && t.kind === "ident")?.line).toBe(3);
    expect(result.tokens.find((t) => t.text === "y")?.line).toBe(7);
  });

  it.each([
    ["an unterminated comment", "/* never closed"],
    ["an unterminated string", 'String s = "abc;\nint x;'],
    ["an unterminated text block", 'String s = """\nabc'],
    ["an unterminated char", "char c = 'a;\n"],
    ["a text block without a line break", 'String s = """abc""";'],
    ["a stray control character", "int a;\u0001"],
    ["a non-ASCII punctuation mark", "int a\u00a0= 1;"],
  ])("reports %s", (_label, source) => {
    expect(tokenizeJava(source).error).not.toBeNull();
  });

  it("finds unicode escapes only when the backslash count is odd", () => {
    expect(findUnicodeEscape("int a;\nchar c = '\\u0041';")).toBe(2);
    expect(findUnicodeEscape('String s = "\\\\u0041";')).toBeNull();
    expect(findUnicodeEscape('String s = "\\\\\\u0041";')).toBe(1);
    expect(findUnicodeEscape("no escapes here")).toBeNull();
  });
});

describe("structure", () => {
  it("reads package, imports, members and annotations", () => {
    const outcome = parseJava(
      [
        "package a.b;",
        "import static org.junit.jupiter.api.Assertions.*;",
        "import java.util.List;",
        "public class T {",
        "  private static final List<String> L = List.of(\"a\", \"b\");",
        "  int x = 1, y[] = {1, 2};",
        "  @org.junit.jupiter.api.Test @Tag(\"a\") public void t() throws Exception { f(); }",
        "  static { }",
        "  T() {}",
        "  abstract int g();",
        "  class Inner { @Test void n() {} }",
        "}",
      ].join("\n"),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    const { parsed } = outcome;
    expect(parsed.packageName).toBe("a.b");
    expect(parsed.imports.map((i) => [i.name, i.isStatic])).toEqual([
      ["org.junit.jupiter.api.Assertions.*", true],
      ["java.util.List", false],
    ]);
    const summary = parsed.members.map((m) => `${m.depth}:${m.kind}:${m.names.join(",")}`);
    expect(summary).toEqual([
      "0:type:T",
      "1:field:L",
      "1:field:x,y",
      "1:method:t",
      "1:init:",
      "1:method:T",
      "1:method:g",
      "1:type:Inner",
      "2:method:n",
    ]);
    const method = parsed.members.find((m) => m.names[0] === "t");
    expect(method?.annotations).toEqual(["Test", "Tag"]);
    expect(method?.modifiers).toEqual(["public"]);
  });

  it.each([
    ["an unbalanced brace", "package a; class T { void f() { }"],
    ["a mismatched bracket", "package a; class T { void f() ] }"],
    ["a field without a semicolon", "package a; class T { int x = 1 }"],
    ["a broken import", "package a; import ; class T {}"],
  ])("rejects %s", (_label, source) => {
    expect(parseJava(source).ok).toBe(false);
  });

  it("splits call arguments at the top level", () => {
    const outcome = parseJava("class T { void f() { g(a, h(b, c), new int[] {1, 2}, \"x,y\"); k(); } }");
    if (!outcome.ok) {
      throw new Error("parse failed");
    }
    const { parsed } = outcome;
    const opens = parsed.tokens.map((t, i) => [t.text, i] as const).filter(([text]) => text === "(");
    const g = opens.find(([, i]) => parsed.tokens[i - 1]?.text === "g")?.[1] ?? -1;
    const k = opens.find(([, i]) => parsed.tokens[i - 1]?.text === "k")?.[1] ?? -1;
    expect(argumentRanges(parsed, g)).toHaveLength(4);
    expect(argumentRanges(parsed, k)).toEqual([]);
  });
});

describe("packages and paths", () => {
  it("allows exactly the listed packages", () => {
    for (const pkg of ["java.util", "java.math", "java.util.stream", "org.junit.jupiter.api", "org.junit.jupiter.params.provider", "org.apache.commons.validator.routines"]) {
      expect(packageAllowed(pkg)).toBe(true);
    }
    for (const pkg of ["java.io", "java.net", "java.lang", "java.lang.reflect", "java.util.concurrent", "java.util.function", "java.time", "org.mockito", "org.junit", "org.junit.jupiterx", "org.apache.commons.validatorx", "org.apache.commons.lang3"]) {
      expect(packageAllowed(pkg)).toBe(false);
    }
  });

  it("takes the package part of an import", () => {
    expect(packageOfName("java.util.stream.Collectors")).toBe("java.util.stream");
    expect(packageOfName("org.junit.jupiter.api.Assertions.*")).toBe("org.junit.jupiter.api");
    expect(packageOfName("java.util.*")).toBe("java.util");
  });

  it("derives the test class from the path", () => {
    expect(testClassFqn(TEST_PATH)).toBe(TEST_CLASS_FQN);
    expect(parseTestPath(TEST_PATH)).toEqual({
      packageName: PACKAGE,
      packagePath: PACKAGE.replaceAll(".", "/"),
      subject: "ISBNValidator",
    });
    for (const bad of [
      "src/main/java/a/b/CGraveyardTest.java",
      "src/test/java/CGraveyardTest.java",
      "src/test/java/a/b/CTest.java",
      "src/test/java/a/../b/CGraveyardTest.java",
      "src/test/java/A/b/CGraveyardTest.java",
      "src/test/java/a/b/cGraveyardTest.java",
      "src/test/java/a/b/GraveyardTest.java",
      "../src/test/java/a/b/CGraveyardTest.java",
    ]) {
      expect(parseTestPath(bad)).toBeNull();
    }
  });
});

describe("checkCandidate accepts", () => {
  it("a well formed new file with one test", () => {
    const report = checkCandidate(candidateOf(javaSource()), emptyBase());
    expect(report.findings).toEqual([]);
    expect(report.testClass).toBe(TEST_CLASS_FQN);
    expect(report.testMethods.map((m) => m.name)).toEqual(["firstCase"]);
    expect(report.newTestMethods.map((m) => m.name)).toEqual(["firstCase"]);
  });

  it("the license header of the sibling test when there is one", () => {
    const sibling = "/*\n * Licensed to the Apache Software Foundation (ASF) under a different wording.\n */\npackage x;\n";
    const base = emptyBase({ [`src/test/java/${PACKAGE.replaceAll(".", "/")}/ISBNValidatorTest.java`]: sibling });
    const header = "/*\n * Licensed to the Apache Software Foundation (ASF) under a different wording.\n */";
    expect(rulesFor(javaSource({ header }), {}, base)).toEqual([]);
    expect(rulesFor(javaSource(), {}, base)).toContain("license-header");
  });

  it("windows line endings", () => {
    expect(rulesFor(javaSource().replaceAll("\n", "\r\n"))).toEqual([]);
  });

  it("banned words in comments and string literals", () => {
    const body = [
      "// Thread.sleep(10); System.exit(1); new java.io.File(\"x\");",
      "/* Assumptions.assumeTrue(false); Class.forName(\"x\"); */",
      "String a = \"Thread.sleep(1)\";",
      "String b = \"/* System.getProperty */\";",
      "String c = \"// System.exit(0)\";",
      "String d = \"quote \\\" Thread.sleep(1) \\\" end\";",
      "String e = \"\"\"",
      "    System.exit(1); @Disabled import java.io.File;",
      "    \"\"\";",
      "char q = '\"';",
    ].join("\n");
    expect(rulesForBody(body)).toEqual([]);
  });

  it("a parameterized test, helpers, loops and java.util streams", () => {
    const imports = [
      DEFAULT_IMPORTS,
      "import java.util.List;",
      "import java.util.stream.Collectors;",
      "import java.math.BigInteger;",
      "import org.junit.jupiter.params.ParameterizedTest;",
      "import org.junit.jupiter.params.provider.ValueSource;",
      "import org.apache.commons.validator.routines.checkdigit.LuhnCheckDigit;",
    ].join("\n");
    const members = [
      "    @ParameterizedTest",
      "    @ValueSource(strings = {\"a\", \"b\"})",
      "    void each(String value) {",
      "        check(value);",
      "    }",
      "",
      "    @Test",
      "    void looped() {",
      "        for (String s : List.of(\"a\", \"b\")) {",
      "            assertEquals(s, s.trim());",
      "        }",
      "        assertEquals(BigInteger.ONE, BigInteger.valueOf(1));",
      "        assertEquals(\"a,b\", List.of(\"a\", \"b\").stream().collect(Collectors.joining(\",\")));",
      "    }",
      "",
      "    private static final int COUNT = 3;",
      "",
      "    private static void check(String value) {",
      "        assertTrue(!value.isEmpty());",
      "        assertEquals(3, COUNT);",
      "    }",
    ].join("\n");
    expect(rulesFor(javaSource({ imports, members }))).toEqual([]);
  });

  it("an explicitly seeded Random and a String.format with a Locale", () => {
    const imports = [DEFAULT_IMPORTS, "import java.util.Locale;", "import java.util.Random;"].join("\n");
    const body = "Random r = new Random(42L);\nString s = String.format(Locale.ROOT, \"%d\", r.nextInt(5));\nString t = \"A\".toLowerCase(Locale.ROOT);";
    expect(rulesFor(javaSource({ imports, members: methodWith(body) }))).toEqual([]);
  });
});

describe("checkCandidate rejects", () => {
  it.each([
    ["Thread.sleep", "Thread.sleep(10);", "thread-sleep"],
    ["a bare sleep", "sleep(10);", "thread-sleep"],
    ["a sleep hidden after a comment", "/* x */ Thread.sleep(1);", "thread-sleep"],
    ["a thread", "new Thread(() -> {}).start();", "thread"],
    ["System.exit", "System.exit(1);", "system-exit"],
    ["Runtime exit", "Runtime.getRuntime().exit(1);", "process"],
    ["a system property", "String s = System.getProperty(\"user.dir\");", "system-property"],
    ["the environment", "String s = System.getenv(\"HOME\");", "system-property"],
    ["System.setProperty", "System.setProperty(\"a\", \"b\");", "system-property"],
    ["the line separator", "String s = System.lineSeparator();", "system-property"],
    ["another System member", "System.gc();", "system-access"],
    ["standard input", "Object o = System.in;", "system-access"],
    ["the clock", "long t = System.currentTimeMillis();", "time"],
    ["the nano clock", "long t = System.nanoTime();", "time"],
    ["a Date", "Object d = new Date();", "time"],
    ["an Instant", "Object d = Instant.now();", "time"],
    ["a LocalDate", "Object d = LocalDate.now();", "time"],
    ["a Calendar", "Object d = Calendar.getInstance();", "time"],
    ["a unseeded Random", "int n = new Random().nextInt();", "randomness"],
    ["a Random method reference", "Object s = (java.util.function.Supplier<Object>) Random::new;", "randomness"],
    ["Math.random", "double d = Math.random();", "randomness"],
    ["a random UUID", "Object u = UUID.randomUUID();", "randomness"],
    ["a secure random", "Object r = new SecureRandom();", "randomness"],
    ["a thread local random", "int n = ThreadLocalRandom.current().nextInt();", "randomness"],
    ["an unseeded shuffle", "Collections.shuffle(list);", "randomness"],
    ["the default locale", "Locale l = Locale.getDefault();", "locale"],
    ["setting the default locale", "Locale.setDefault(Locale.US);", "locale"],
    ["toLowerCase without a locale", "String s = \"A\".toLowerCase();", "locale"],
    ["toUpperCase without a locale", "String s = \"a\".toUpperCase();", "locale"],
    ["String.format without a locale", "String s = String.format(\"%d\", 1);", "locale"],
    ["formatted", "String s = \"%d\".formatted(1);", "locale"],
    ["a number format", "Object f = NumberFormat.getInstance();", "locale"],
    ["Class.forName", "Object c = Class.forName(\"x\");", "reflection"],
    ["setAccessible", "m.setAccessible(true);", "reflection"],
    ["getDeclaredMethod", "Object m = c.getDeclaredMethod(\"x\");", "reflection"],
    ["a Method type", "Method m = null;", "reflection"],
    ["a Field type", "Field f = null;", "reflection"],
    ["a class loader", "Object l = ClassLoader.getSystemClassLoader();", "reflection"],
    ["a mock", "Object m = mock(Object.class);", "mocking"],
    ["a Mockito call", "Mockito.verify(null);", "mocking"],
    ["a spy", "Object m = spy(new Object());", "mocking"],
    ["an assumption", "Assumptions.assumeTrue(false);", "assumption"],
    ["a static assumption", "assumeTrue(false);", "assumption"],
    ["a File", "Object f = new File(\"x\");", "file-access"],
    ["Files", "Object f = Files.readAllLines(null);", "file-access"],
    ["a classpath resource", "Object f = getClass().getResourceAsStream(\"x\");", "file-access"],
    ["a Scanner", "Object s = new Scanner(\"x\");", "file-access"],
    ["a process", "Object p = new ProcessBuilder(\"ls\").start();", "process"],
    ["a socket", "Object s = new Socket();", "network"],
    ["a URL", "Object u = new URL(\"http://x\");", "network"],
    ["an HTTP client", "Object c = HttpClient.newHttpClient();", "network"],
    ["a timeout assertion", "assertTimeout(null, () -> {});", "time"],
    ["a fully qualified file", "java.io.File f = null;", "qualified-name"],
    ["a fully qualified URL", "Object u = new java.net.URL(\"x\");", "qualified-name"],
    ["a fully qualified reflect type", "java.lang.reflect.Method m = null;", "qualified-name"],
    ["a fully qualified Mockito", "Object m = org.mockito.Mockito.mock(Object.class);", "qualified-name"],
    ["a trivial true assertion", "assertTrue(true);", "trivial-assertion"],
    ["a trivial false assertion", "assertFalse(false);", "trivial-assertion"],
    ["a trivial equality", "assertEquals(1, 1);", "trivial-assertion"],
  ])("%s", (_label, body, rule) => {
    expect(rulesForBody(body)).toContain(rule);
  });

  it.each([
    ["@Disabled", "@Disabled\n    @Test", "disabled"],
    ["@DisabledOnOs", "@DisabledOnOs(OS.WINDOWS)\n    @Test", "disabled"],
    ["@EnabledIf", "@EnabledIf(\"x\")\n    @Test", "disabled"],
    ["@Order", "@Order(1)\n    @Test", "ordering"],
    ["@Timeout", "@Timeout(5)\n    @Test", "time"],
    ["@TestFactory", "@TestFactory", "test-kind"],
    ["@Mock", "@Mock\n    @Test", "mocking"],
    ["@TempDir", "@TempDir\n    @Test", "file-access"],
  ])("the annotation %s", (_label, annotation, rule) => {
    expect(rulesFor(javaSource({ members: methodWith("", "firstCase", annotation) }))).toContain(rule);
  });

  it("a class-level ordering annotation", () => {
    const source = javaSource().replace("public class", "@TestMethodOrder(MethodOrderer.OrderAnnotation.class)\npublic class");
    expect(rulesFor(source)).toContain("ordering");
  });

  it.each([
    ["java.io", "import java.io.File;"],
    ["java.net", "import java.net.URL;"],
    ["java.nio.file", "import java.nio.file.Files;"],
    ["java.time", "import java.time.Instant;"],
    ["java.util.concurrent", "import java.util.concurrent.TimeUnit;"],
    ["java.util.function", "import java.util.function.Function;"],
    ["java.lang.reflect", "import java.lang.reflect.Method;"],
    ["a static import from java.lang", "import static java.lang.System.getProperty;"],
    ["mockito", "import org.mockito.Mockito;"],
    ["a wildcard outside the list", "import java.io.*;"],
    ["a library", "import org.apache.commons.lang3.StringUtils;"],
    ["junit 4", "import org.junit.Test;"],
  ])("an import from %s", (_label, line) => {
    const imports = `${DEFAULT_IMPORTS}\n${line}`;
    expect(rulesFor(javaSource({ imports }))).toContain("import");
  });

  it.each([
    ["a non-final static field", "    private static int counter = 0;\n", "static-state"],
    ["a static field without an initializer", "    static String last;\n", "static-state"],
    ["a static initializer block", "    static {\n        System.out.print(\"\");\n    }\n", "static-state"],
  ])("%s", (_label, member, rule) => {
    expect(rulesFor(javaSource({ members: `${member}\n${FIRST_METHOD}` }))).toContain(rule);
  });

  it.each([
    ["an array", "private static final int[] DATA = {1, 2, 3};"],
    ["an array declared C style", "private static final int DATA[] = {1, 2, 3};"],
    ["a second declarator that is an array", "private static final int ONE = 1, DATA[] = {1};"],
    ["an array of strings", "private static final String[] WORDS = {\"a\"};"],
    ["a list", "private static final java.util.List<String> NAMES = new java.util.ArrayList<>();"],
    ["an immutable list", "private static final java.util.List<String> NAMES = java.util.List.of(\"a\");"],
    ["a map", "private static final java.util.Map<String, Integer> M = new java.util.HashMap<>();"],
    ["a StringBuilder", "private static final StringBuilder SB = new StringBuilder();"],
    ["an AtomicInteger", "private static final java.util.concurrent.atomic.AtomicInteger N = new java.util.concurrent.atomic.AtomicInteger();"],
    ["a plain Object", "private static final Object LOCK = new Object();"],
    ["a validator singleton", "private static final org.apache.commons.validator.routines.ISBNValidator V = org.apache.commons.validator.routines.ISBNValidator.getInstance();"],
    ["a static field of an interface", "interface Shared {\n        java.util.List<String> NAMES = new java.util.ArrayList<>();\n    }"],
  ])("a static field that is %s is refused, whatever the tests do with it", (_label, member) => {
    const findings = checkCandidate(candidateOf(javaSource({ members: `    ${member}\n\n${FIRST_METHOD}` })), emptyBase()).findings;
    expect(findings.filter((f) => f.rule === "static-state")).not.toEqual([]);
  });

  it.each([
    ["Collections.addAll on a static list", "java.util.Collections.addAll(NAMES, \"x\");"],
    ["an alias of a static list", "var s = NAMES;\ns.add(\"x\");"],
    ["setCharAt on a static builder", "SB.setCharAt(0, 'x');"],
  ])("closes the gap of %s: the field itself is refused", (_label, statement) => {
    const members = [
      "    private static final java.util.List<String> NAMES = new java.util.ArrayList<>();",
      "    private static final StringBuilder SB = new StringBuilder(\"a\");",
      "",
      methodWith(statement),
    ].join("\n");
    const messages = checkCandidate(candidateOf(javaSource({ members })), emptyBase()).findings.filter((f) => f.rule === "static-state").map((f) => f.message);
    expect(messages.some((m) => m.includes("NAMES"))).toBe(true);
    expect(messages.some((m) => m.includes("SB"))).toBe(true);
  });

  it.each([
    ["primitives", "private static final int A = 1;\n    private static final long B = 2L;\n    private static final boolean C = true;\n    private static final char D = 'd';\n    private static final double E = 1.5;"],
    ["a String", "private static final String NAME = \"x\";"],
    ["boxed primitives", "private static final Integer I = 1;\n    private static final Boolean B = Boolean.TRUE;\n    private static final Character C = 'c';"],
    ["an enum of the file", "enum Kind { ONE, TWO }\n\n    private static final Kind KIND = Kind.ONE;"],
    ["several declarators of one kind", "private static final int X = 1, Y = 2;"],
    ["annotated and modified fields", "@SuppressWarnings(\"unused\") public static final transient int Z = 3;"],
    ["an instance field", "private java.util.List<String> names = new java.util.ArrayList<>();"],
    ["an interface constant of an immutable kind", "interface Limits {\n        int MAX = 3;\n        String LABEL = \"x\";\n    }"],
  ])("a static field of an immutable kind is allowed: %s", (_label, member) => {
    const members = `    ${member}\n\n${FIRST_METHOD}`;
    expect(rulesFor(javaSource({ members }))).toEqual([]);
  });

  it("says what a static field may hold", () => {
    const members = `    private static final java.util.List<String> NAMES = new java.util.ArrayList<>();\n\n${FIRST_METHOD}`;
    const message = checkCandidate(candidateOf(javaSource({ members })), emptyBase()).findings.find((f) => f.rule === "static-state")?.message ?? "";
    expect(message).toMatch(/static field NAMES has the type java\.util\.List<String>/);
    expect(message).toMatch(/a primitive, a String, a boxed primitive or an enum of this file/);
  });

  it.each([
    ["@Disabled", "@Test @Disabled"],
    ["@Disabled written in full", "@Test @org.junit.jupiter.api.Disabled"],
    ["@Disabled written in full with a reason", "@Test @org.junit.jupiter.api.Disabled(\"later\")"],
    ["a condition annotation written in full", "@Test @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)"],
    ["an Enabled condition written in full", "@Test @org.junit.jupiter.api.condition.EnabledIfSystemProperty(named = \"a\", matches = \"b\")"],
    ["@EnabledOnOs", "@Test @EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)"],
  ])("%s", (_label, annotation) => {
    expect(rulesFor(javaSource({ members: methodWith("", "firstCase", annotation) }))).toContain("disabled");
  });

  it("does not mistake a field or a method called Disabled for an annotation", () => {
    const members = methodWith("boolean Disabled = false;\nassertTrue(!Disabled);");
    expect(rulesFor(javaSource({ members }))).not.toContain("disabled");
  });

  it.each([
    ["System.identityHashCode", "int h = System.identityHashCode(\"a\");", "identity-hash"],
    ["identityHashCode through a static import", "int h = identityHashCode(\"a\");", "identity-hash"],
    ["the hash of a new Object", "int h = new Object().hashCode();", "identity-hash"],
    ["the hash of an Object cast", "Object o = \"a\";\nint h = ((Object) o).hashCode();", "identity-hash"],
    ["a parallel stream", "long n = java.util.List.of(1, 2).parallelStream().count();", "parallel"],
    ["parallel() on a stream", "long n = java.util.List.of(1, 2).stream().parallel().count();", "parallel"],
    ["a parallelStream method reference", "Object f = (java.util.function.Function<java.util.List<String>, Object>) java.util.List::parallelStream;", "parallel"],
  ])("%s", (_label, body, rule) => {
    expect(rulesFor(javaSource({ members: methodWith(body) }))).toContain(rule);
  });

  it("allows hashCode of a value whose hash is defined, and a variable named parallel", () => {
    const body = "String s = \"a\";\nint parallel = s.hashCode();\nassertEquals(97, parallel);";
    expect(rulesFor(javaSource({ members: methodWith(body) }))).toEqual([]);
  });

  it.each([
    ["a GitHub token", "String t = \"ghp_abcdefghijklmnop12345678\";"],
    ["a fine-grained GitHub token", "String t = \"github_pat_11ABCDEFG0abcdefghijkl_mnop\";"],
    ["an Anthropic key", "String t = \"sk-ant-api03-abcdefgh12345678\";"],
    ["a SonarQube project token", `String t = "${SONAR_PROJECT_PREFIX}0123456789abcdefghijklmnopqrstuv";`],
    ["a SonarQube user token", `String t = "${SONAR_USER_PREFIX}0123456789abcdefghijklmnopqrstuv";`],
    ["an AWS access key", "String t = \"AKIAIOSFODNN7EXAMPLE\";"],
    ["a long high-entropy literal", "String t = \"Zk3rT9qLw2Xv8NbYc5HdFj7MgP4sQe1UaR6o\";"],
    ["a token in a text block", "String t = \"\"\"\n            word Zk3rT9qLw2Xv8NbYc5HdFj7MgP4sQe1UaR6o\n            \"\"\";"],
  ])("refuses a secret: %s", (_label, statement) => {
    const findings = checkCandidate(candidateOf(javaSource({ members: methodWith(statement) })), emptyBase()).findings;
    const secret = findings.filter((f) => f.rule === "secret");
    expect(secret).not.toEqual([]);
    expect(JSON.stringify(findings)).not.toMatch(/Zk3rT9|abcdefghijklmnop|0123456789abcdef|AKIAIOSF|ABCDEFG0|api03/);
  });

  it("finds a token in a comment and in a file that cannot be parsed", () => {
    const inComment = javaSource({ members: `    // token ghp_abcdefghijklmnop12345678\n${FIRST_METHOD}` });
    expect(rulesFor(inComment)).toContain("secret");
    expect(rulesFor("ghp_abcdefghijklmnop12345678 {{{", {}, emptyBase())).toContain("secret");
  });

  it("does not mistake ordinary test data for a secret", () => {
    const body = [
      "String sha = \"da39a3ee5e6b4b0d3255bfef95601890afd80709\";",
      "String digits = \"12345678901234567890123456789012345\";",
      "String letters = \"abcdefghijklmnopqrstuvwxyzabcdefghijklmnop\";",
      "String repeated = \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1\";",
      "String sentence = \"this is an ordinary sentence of more than thirty-two characters 12\";",
      "String path = \"src/test/java/org/apache/commons/validator/routines/Foo.java\";",
      "String short1 = \"AKIA\";",
      "assertEquals(sha.length(), 40);",
    ].join("\n");
    expect(rulesFor(javaSource({ members: methodWith(body) }))).toEqual([]);
  });

  it("refuses a test method whose name the verifier could not pass to Maven", () => {
    const members = [FIRST_METHOD, "", methodWith("", "caf\u00e9Case")].join("\n");
    expect(rulesFor(javaSource({ members }))).toContain("test-method-name");
    expect(rulesFor(javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}` }))).not.toContain("test-method-name");
  });

  it("a unicode escape, even one that would form a comment", () => {
    const source = javaSource({ members: methodWith("String s = \"a\";\n\\u002f\\u002f Thread.sleep(1);") });
    expect(rulesFor(source)).toContain("unicode-escape");
    expect(rulesFor(javaSource({ members: methodWith("char c = '\\u0041';") }))).toContain("unicode-escape");
  });

  it("source that cannot be read as Java", () => {
    const broken = javaSource().replace("}\n", "").concat("");
    expect(rulesFor(broken)).toContain("syntax");
    expect(rulesFor(javaSource({ members: methodWith("String s = \"unterminated;") }))).toContain("syntax");
  });

  it("a test without any assertion", () => {
    const members = ["    @Test", "    void noAssert() {", "        int x = 1 + 1;", "    }"].join("\n");
    const rules = rulesFor(javaSource({ members }));
    expect(rules).toContain("no-assertion");
  });

  it("an assertion that only appears in a comment or a string", () => {
    const members = ["    @Test", "    void fake() {", "        // assertEquals(1, 2);", "        String s = \"assertTrue(false)\";", "    }"].join("\n");
    expect(rulesFor(javaSource({ members }))).toContain("no-assertion");
  });

  it("a hollow method that shadows the JUnit name", () => {
    const members = [
      "    @Test",
      "    void fake() {",
      "        assertEquals(1, 2);",
      "    }",
      "",
      "    static void assertEquals(int a, int b) {",
      "    }",
    ].join("\n");
    expect(rulesFor(javaSource({ members }))).toContain("no-assertion");
  });

  it("a helper that never asserts", () => {
    const members = [
      "    @Test",
      "    void viaHelper() {",
      "        check(\"a\");",
      "    }",
      "",
      "    private static void check(String s) {",
      "        s.length();",
      "    }",
    ].join("\n");
    expect(rulesFor(javaSource({ members }))).toContain("no-assertion");
  });

  it("a file with no test method, including a @Test that is only in a comment", () => {
    const members = ["    // @Test", "    void helper() {", "        assertEquals(1, 2);", "    }"].join("\n");
    expect(rulesFor(javaSource({ members }))).toContain("no-test");
  });

  it("a wrong license header, package, class or path", () => {
    expect(rulesFor(javaSource({ header: "/* my own header */" }))).toContain("license-header");
    expect(rulesFor(`// header\n${javaSource().split("*/\n").slice(1).join("*/\n")}`)).toContain("license-header");
    expect(rulesFor(javaSource({ packageName: "org.other" }))).toContain("package");
    expect(rulesFor(javaSource({ className: "OtherGraveyardTest" }))).toContain("top-level-type");
    const two = `${javaSource()}\nclass Extra {}\n`;
    expect(rulesFor(two)).toContain("top-level-type");
    expect(rulesFor(javaSource(), { testPath: "src/test/java/org/apache/commons/validator/routines/ISBNValidatorTest.java" })).toContain("path");
    expect(rulesFor(javaSource(), { testPath: "src/main/java/org/apache/commons/validator/routines/ISBNValidatorGraveyardTest.java" })).toContain("path");
    expect(rulesFor(javaSource(), { testClassName: "WrongGraveyardTest" })).toContain("class-name");
    expect(rulesFor(javaSource(), { className: "org.other.ISBNValidator" })).toContain("package");
  });

  it("bad metadata", () => {
    expect(rulesFor(javaSource(), { contentSha256: "0".repeat(64) })).toContain("content-hash");
    expect(rulesFor(javaSource(), { baseCommit: "main" })).toContain("base-commit");
    expect(rulesFor(javaSource(), { round: 4 })).toContain("round");
    expect(rulesFor("")).toContain("size");
  });

  it("every finding carries a rule, a message and the line", () => {
    const { findings } = checkCandidate(candidateOf(javaSource({ members: methodWith("\nThread.sleep(1);") })), emptyBase());
    const sleep = findings.find((f) => f.rule === "thread-sleep");
    expect(sleep?.message).toMatch(/sleep/);
    expect(sleep?.line).toBeGreaterThan(8);
  });
});

describe("previously accepted tests", () => {
  const previous = javaSource({ members: FIRST_METHOD });
  const extended = javaSource({ members: `${FIRST_METHOD}\n\n${SECOND_METHOD}` });

  it("accepts a file that keeps them byte for byte and adds one", () => {
    const report = checkCandidate(candidateOf(extended, { previousContent: previous }), emptyBase());
    expect(report.findings).toEqual([]);
    expect(report.newTestMethods.map((m) => m.name)).toEqual(["secondCase"]);
  });

  it("rejects a changed previous test", () => {
    const changed = javaSource({ members: `${FIRST_METHOD.replace("0306406152", "0306406153")}\n\n${SECOND_METHOD}` });
    const findings = checkCandidate(candidateOf(changed, { previousContent: previous }), emptyBase()).findings;
    expect(findings.some((f) => f.rule === "previous-test" && f.message.includes("was changed"))).toBe(true);
  });

  it("rejects a removed previous test", () => {
    const findings = checkCandidate(candidateOf(javaSource({ members: SECOND_METHOD }), { previousContent: previous }), emptyBase()).findings;
    expect(findings.some((f) => f.rule === "previous-test" && f.message.includes("is missing"))).toBe(true);
  });

  it("rejects a file that adds nothing", () => {
    expect(rulesFor(previous, { previousContent: previous })).toContain("no-new-test");
  });

  it("takes the file of the base tree as the previous version when none is given", () => {
    const base = emptyBase({ [TEST_PATH]: previous });
    expect(rulesFor(extended, {}, base)).toEqual([]);
    expect(rulesFor(javaSource({ members: SECOND_METHOD }), {}, base)).toContain("previous-test");
  });

  it("rejects a previousContent that disagrees with the base tree, or that is not Java", () => {
    const base = emptyBase({ [TEST_PATH]: previous });
    expect(rulesFor(extended, { previousContent: javaSource({ members: SECOND_METHOD }) }, base)).toContain("previous-content");
    expect(rulesFor(extended, { previousContent: "class {{{" })).toContain("previous-content");
  });
});

describe("extractAssertions", () => {
  it("lists assertions in source order, with lines, inside loops, helpers and parameterized tests", () => {
    const members = [
      "    @ParameterizedTest",
      "    @ValueSource(strings = {\"a\"})",
      "    void each(String v) {",
      "        assertEquals(\"a\", v);",
      "    }",
      "",
      "    @Test",
      "    void looped() {",
      "        for (int i = 0; i < 3; i++) {",
      "            Assertions.assertTrue(i < 3, \"in range\");",
      "        }",
      "        assertAll(",
      "            () -> assertNotNull(\"x\"),",
      "            () -> assertFalse(\"y\".isEmpty()));",
      "        assertThrows(IllegalStateException.class, () -> { throw new IllegalStateException(); });",
      "    }",
      "",
      "    private static void helper() {",
      "        org.junit.jupiter.api.Assertions.assertNull(null);",
      "    }",
    ].join("\n");
    const found = extractAssertions(javaSource({ members }));
    expect(found.map((a) => a.assertionId)).toEqual(["A1", "A2", "A3", "A4", "A5", "A6"]);
    expect(found.map((a) => a.code)).toEqual([
      "assertEquals(\"a\", v)",
      "Assertions.assertTrue(i < 3, \"in range\")",
      "assertNotNull(\"x\")",
      "assertFalse(\"y\".isEmpty())",
      "assertThrows(IllegalStateException.class, () -> { throw new IllegalStateException(); })",
      "Assertions.assertNull(null)",
    ]);
    expect(found.map((a) => a.line)).toEqual([29, 35, 38, 39, 40, 44]);
  });

  it("keeps an assertAll that wraps nothing it can see, and ignores text in comments and strings", () => {
    const members = methodWith("assertAll(helperA(), helperB());\n// assertEquals(1, 2);\nString s = \"assertTrue(x)\";");
    expect(extractAssertions(javaSource({ members })).map((a) => a.code)).toEqual(["assertAll(helperA(), helperB())", "assertEquals(1, 1 + 0)"]);
  });

  it("returns nothing for source that cannot be read", () => {
    expect(extractAssertions("class {")).toEqual([]);
  });
});

describe("listTestMethods", () => {
  it("counts assertions through helpers and reports the exact method text", () => {
    const members = [
      "    @Test",
      "    void viaHelper() {",
      "        check(\"a\");",
      "    }",
      "",
      "    private static void check(String s) {",
      "        assertEquals(\"a\", s);",
      "    }",
    ].join("\n");
    const source = javaSource({ members });
    const methods = listTestMethods(source);
    expect(methods).toHaveLength(1);
    expect(methods?.[0]?.assertionCount).toBe(1);
    expect(methods?.[0]?.text).toBe("@Test\n    void viaHelper() {\n        check(\"a\");\n    }");
    expect(source).toContain(methods?.[0]?.text ?? "never");
    expect(CLASS_NAME).toContain(PACKAGE);
    expect(TEST_CLASS_NAME).toBe("ISBNValidatorGraveyardTest");
  });
});
