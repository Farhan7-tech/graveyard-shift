import { describe, expect, it } from "vitest";
import { redactDeep, redactSecrets, tirionChildEnv } from "../src/env.js";

// Fake secrets are assembled at runtime so no secret-shaped literal is committed.
const alnum = (n: number): string => "A1b2C3d4E5".repeat(Math.ceil(n / 10)).slice(0, n);

describe("tirionChildEnv", () => {
  it("drops ANTHROPIC_BASE_URL and keeps the allowlisted variables", () => {
    const source: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
      PATH: "/bin",
      HOME: "/home/x",
    };
    expect(tirionChildEnv(source)).toEqual({ PATH: "/bin", HOME: "/home/x" });
  });

  it("keeps what Tirion needs on Windows and on POSIX, and its own TIRION_ variables", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "p",
      HOME: "h",
      USERPROFILE: "u",
      APPDATA: "a",
      LOCALAPPDATA: "l",
      TEMP: "t",
      TMP: "t2",
      TMPDIR: "t3",
      LANG: "C.UTF-8",
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "cmd.exe",
      TIRION_SETTINGS_PATH: "s",
      TIRION_CREDENTIAL_0123: "credential",
    };
    expect(tirionChildEnv(source)).toEqual(source);
  });

  it.each(["GITHUB_TOKEN", "GH_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "GRAVEYARD_TIRION", "SSH_AUTH_SOCK", "ANTHROPIC_BASE_URL_OTHER", "KEEP"])(
    "never passes %s on",
    (name) => {
      expect(tirionChildEnv({ PATH: "/bin", [name]: "value" })).toEqual({ PATH: "/bin" });
    },
  );

  it("matches the key case-insensitively", () => {
    const source: NodeJS.ProcessEnv = {
      Path: "x",
      SystemRoot: "y",
      tirion_home: "z",
      Anthropic_Base_Url: "x",
      anthropic_base_url: "y",
      Github_Token: "t",
    };
    expect(tirionChildEnv(source)).toEqual({ Path: "x", SystemRoot: "y", tirion_home: "z" });
  });

  it("never mutates the source", () => {
    const source: NodeJS.ProcessEnv = { ANTHROPIC_BASE_URL: "x", A: "1", PATH: "p" };
    const copy = tirionChildEnv(source);
    expect(source).toEqual({ ANTHROPIC_BASE_URL: "x", A: "1", PATH: "p" });
    expect(copy).not.toBe(source);
  });

  it("drops variables whose value is undefined", () => {
    const source: NodeJS.ProcessEnv = { PATH: undefined, HOME: "h" };
    expect(Object.keys(tirionChildEnv(source))).toEqual(["HOME"]);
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

  it("does not redact a token that continues an alphanumeric run", () => {
    const text = "mask" + "sk-" + alnum(24);
    expect(redactSecrets(text)).toBe(text);
  });

  it.each(["\\n", "\\t", "\\r", "\\u000b"])(
    "redacts a token that follows the serialized escape %s",
    (escape) => {
      const secret = "gh" + "p_" + alnum(36);
      const bearer = alnum(30);
      const out = redactSecrets(`{"a":"x${escape}${secret}${escape}Bearer ${bearer}"}`);
      expect(out).toBe(`{"a":"x${escape}[REDACTED]${escape}Bearer [REDACTED]"}`);
    },
  );
});

describe("redactDeep", () => {
  const secret = (): string => "sk-" + "ant-" + alnum(40);

  it("redacts a secret after a real newline or tab before serialization", () => {
    const value = { a: `line\n${secret()}`, b: `x\t${secret()}` };
    const json = JSON.stringify(redactDeep(value));
    expect(json).not.toContain(secret());
    expect(redactDeep(value)).toEqual({ a: "line\n[REDACTED]", b: "x\t[REDACTED]" });
  });

  it("handles quotes in strings", () => {
    const value = `say "${secret()}" and 'x'`;
    expect(redactDeep(value)).toBe(`say "[REDACTED]" and 'x'`);
  });

  it("walks arrays and nested objects", () => {
    const value = { list: [secret(), { deep: [`a\n${secret()}`] }], n: 1, ok: true, none: null };
    expect(redactDeep(value)).toEqual({
      list: ["[REDACTED]", { deep: ["a\n[REDACTED]"] }],
      n: 1,
      ok: true,
      none: null,
    });
  });

  it("redacts object keys", () => {
    const out = redactDeep({ [secret()]: "v", nested: { [`k\n${secret()}`]: 1 } });
    expect(JSON.stringify(out)).not.toContain(alnum(40));
    expect(out).toEqual({ "[REDACTED]": "v", nested: { "k\n[REDACTED]": 1 } });
  });

  it("does not mutate its input", () => {
    const value = { a: secret() };
    redactDeep(value);
    expect(value.a).toBe(secret());
  });
});
