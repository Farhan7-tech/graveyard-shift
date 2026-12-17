import { describe, expect, it } from "vitest";
import { redactSecrets, tirionChildEnv } from "../src/env.js";

// Fake secrets are assembled at runtime so no secret-shaped literal is committed.
const alnum = (n: number): string => "A1b2C3d4E5".repeat(Math.ceil(n / 10)).slice(0, n);

describe("tirionChildEnv", () => {
  it("removes ANTHROPIC_BASE_URL and keeps everything else", () => {
    const source: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
      PATH: "/bin",
      HOME: "/home/x",
    };
    expect(tirionChildEnv(source)).toEqual({ PATH: "/bin", HOME: "/home/x" });
  });

  it("matches the key case-insensitively", () => {
    const source: NodeJS.ProcessEnv = {
      Anthropic_Base_Url: "x",
      anthropic_base_url: "y",
      KEEP: "1",
    };
    expect(tirionChildEnv(source)).toEqual({ KEEP: "1" });
  });

  it("does not remove similarly named variables", () => {
    const source: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "placeholder",
      ANTHROPIC_BASE_URL_OTHER: "z",
    };
    expect(tirionChildEnv(source)).toEqual(source);
  });

  it("never mutates the source", () => {
    const source: NodeJS.ProcessEnv = { ANTHROPIC_BASE_URL: "x", A: "1" };
    const copy = tirionChildEnv(source);
    expect(source).toEqual({ ANTHROPIC_BASE_URL: "x", A: "1" });
    expect(copy).not.toBe(source);
  });

  it("preserves undefined values as-is", () => {
    const source: NodeJS.ProcessEnv = { A: undefined };
    expect(Object.keys(tirionChildEnv(source))).toEqual(["A"]);
  });

  it("defaults to process.env without mutating it", () => {
    const key = "ANTHROPIC_BASE_URL";
    const previous = process.env[key];
    process.env[key] = "https://example.invalid/";
    try {
      expect(Object.keys(tirionChildEnv()).map((k) => k.toUpperCase())).not.toContain(key);
      expect(process.env[key]).toBe("https://example.invalid/");
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  });
});

describe("redactSecrets", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["Anthropic key", "sk-" + "ant-" + alnum(40)],
    ["OpenAI key", "sk-" + "proj-" + alnum(32)],
    ["GitHub classic token", "gh" + "p_" + alnum(36)],
    ["GitHub OAuth token", "gh" + "o_" + alnum(36)],
    ["GitHub server token", "gh" + "s_" + alnum(36)],
    ["GitHub fine-grained token", "github" + "_pat_" + alnum(40)],
    ["Sonar project token", "sq" + "p_" + alnum(40)],
    ["Sonar user token", "sq" + "u_" + alnum(40)],
    ["Sonar analysis token", "sq" + "a_" + alnum(40)],
  ];

  it.each(cases)("redacts a %s", (_label, secret) => {
    const out = redactSecrets(`before ${secret} after`);
    expect(out).toBe("before [REDACTED] after");
    expect(out).not.toContain(secret);
  });

  it("redacts Bearer tokens and keeps the scheme", () => {
    const token = alnum(30) + ".abc-def_ghi";
    expect(redactSecrets(`Authorization: Bearer ${token}`)).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSecrets(`authorization: bearer ${token}`)).toBe(
      "authorization: Bearer [REDACTED]",
    );
  });

  it("redacts complete PEM private key blocks", () => {
    const begin = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const end = "-----END " + "RSA PRIVATE KEY-----";
    const out = redactSecrets(`a\n${begin}\n${alnum(64)}\n${alnum(64)}\n${end}\nb`);
    expect(out).toBe("a\n[REDACTED]\nb");
  });

  it("redacts a PEM block without a closing line through the end of the text", () => {
    const begin = "-----BEGIN " + "PRIVATE KEY-----";
    expect(redactSecrets(`x\n${begin}\n${alnum(64)}`)).toBe("x\n[REDACTED]");
  });

  it("redacts several secrets in one text", () => {
    const a = "sk-" + alnum(24);
    const b = "gh" + "p_" + alnum(24);
    expect(redactSecrets(`${a},${b}`)).toBe("[REDACTED],[REDACTED]");
  });

  it("leaves ordinary text untouched", () => {
    const text = "task-1 ran sk-short and Bearer x with ghp_ nothing; mask-sk-ok";
    expect(redactSecrets(text)).toBe(text);
  });
});
