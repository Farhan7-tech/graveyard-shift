import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SourcesConfigError,
  appliesToClass,
  parseSourcesConfig,
  parseSourcesLock,
  sha256Hex,
  type SourcesConfig,
} from "../../src/sources/config.js";
import {
  SourceFetchError,
  fetchText,
  lockEntryFor,
  parseWikipediaResponse,
  wikipediaApiUrl,
  wikipediaRevisionUrl,
  wikipediaWikitextUrl,
  type HttpGet,
} from "../../src/sources/fetch.js";
import { fetchAllSources } from "../../src/sources/fetch-all.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";

const REPO_CONFIG = join(import.meta.dirname, "..", "..", "config", "sources.json");

const wikipediaBody = (extract = "ISBN text.\r\nSecond line.", revid: number | string = 12345): string =>
  JSON.stringify({
    query: {
      pages: [{ pageid: 1, title: "ISBN", extract, revisions: [{ revid, timestamp: "2025-01-01T00:00:00Z" }] }],
    },
  });

describe("config/sources.json", () => {
  const config = parseSourcesConfig(JSON.parse(readFileSync(REPO_CONFIG, "utf8")));

  it("lists the required public references", () => {
    const pages = config.sources.map((s) => s.page ?? s.url);
    for (const required of [
      "International Securities Identification Number",
      "ISO 3166-1 alpha-2",
      "International Bank Account Number",
      "ISSN",
      "ISBN",
      "Luhn algorithm",
      "SEDOL",
      "CUSIP",
      "CAS Registry Number",
      "European Community number",
      "ABA routing transit number",
      "Payment card number",
      "IPv6 address",
      "https://www.rfc-editor.org/rfc/rfc4291.txt",
    ]) {
      expect(pages).toContain(required);
    }
  });

  it("has wikitext entries for the ISO 3166-1 alpha-2 tables and the IBAN formats table", () => {
    const byId = new Map(config.sources.map((s) => [s.id, s]));
    for (const [id, page] of [["wikitext-iso-3166-1-alpha-2", "ISO 3166-1 alpha-2"], ["wikitext-iban-formats", "International Bank Account Number"]] as const) {
      expect(byId.get(id)).toMatchObject({ type: "wikipedia", format: "wikitext", page, license: "CC BY-SA 4.0" });
    }
    expect(appliesToClass(byId.get("wikitext-iso-3166-1-alpha-2")?.appliesTo ?? [], "org.apache.commons.validator.routines.ISINValidator")).toBe(true);
    expect(appliesToClass(byId.get("wikitext-iban-formats")?.appliesTo ?? [], "org.apache.commons.validator.routines.IBANValidator")).toBe(true);
  });

  it("uses a generic user agent without personal data", () => {
    expect(config.userAgent).toMatch(/^graveyard-shift-source-fetcher\/\d/);
    expect(config.userAgent).not.toMatch(/@|\bmailto\b/i);
  });

  it("applies each source to named target classes", () => {
    expect(config.sources.every((s) => s.appliesTo.length > 0)).toBe(true);
    const forIsbn = config.sources.filter((s) => appliesToClass(s.appliesTo, "org.apache.commons.validator.routines.ISBNValidator"));
    expect(forIsbn.map((s) => s.id)).toContain("wiki-isbn");
    expect(forIsbn.map((s) => s.id)).not.toContain("rfc-4291");
  });
});

describe("parseSourcesConfig", () => {
  const good = {
    version: 1,
    userAgent: "agent/1",
    sources: [
      { id: "a", title: "A", type: "wikipedia", page: "A", url: null, license: "L", appliesTo: ["X"] },
    ],
  };

  it("accepts a valid config", () => {
    expect(parseSourcesConfig(good).sources).toHaveLength(1);
  });

  it.each([
    ["unknown key", { ...good, extra: 1 }],
    ["wrong version", { ...good, version: 2 }],
    ["duplicate ids", { ...good, sources: [good.sources[0], good.sources[0]] }],
    ["rfc outside rfc-editor", { ...good, sources: [{ ...good.sources[0], type: "rfc", page: null, url: "https://example.invalid/rfc1.txt" }] }],
    ["wikipedia without page", { ...good, sources: [{ ...good.sources[0], page: null }] }],
    ["bad id", { ...good, sources: [{ ...good.sources[0], id: "Bad Id" }] }],
    ["empty appliesTo", { ...good, sources: [{ ...good.sources[0], appliesTo: [] }] }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseSourcesConfig(value)).toThrow(SourcesConfigError);
  });
});

describe("parseSourcesLock", () => {
  const entry = { id: "a", url: "https://x", revision: "1", retrievedAt: "2025-01-01T00:00:00.000Z", sha256: "a".repeat(64), license: "L", bytes: 3 };

  it("accepts a valid lock and rejects a bad hash or a duplicate", () => {
    expect(parseSourcesLock({ version: 1, sources: [entry] }).sources).toHaveLength(1);
    expect(() => parseSourcesLock({ version: 1, sources: [{ ...entry, sha256: "xyz" }] })).toThrow(SourcesConfigError);
    expect(() => parseSourcesLock({ version: 1, sources: [entry, entry] })).toThrow(SourcesConfigError);
  });
});

describe("Wikipedia fetching", () => {
  it("builds an API URL that asks for the extract and the revision together", () => {
    const url = new URL(wikipediaApiUrl("Luhn algorithm"));
    expect(url.host).toBe("en.wikipedia.org");
    expect(url.searchParams.get("prop")).toBe("extracts|revisions");
    expect(url.searchParams.get("titles")).toBe("Luhn algorithm");
    expect(url.searchParams.get("explaintext")).toBe("1");
  });

  it("parses text and revision and normalises newlines", () => {
    const fetched = parseWikipediaResponse(wikipediaBody());
    expect(fetched.text).toBe("ISBN text.\nSecond line.\n");
    expect(fetched.revision).toBe("12345");
    expect(fetched.url).toBe("https://en.wikipedia.org/w/index.php?title=ISBN&oldid=12345");
  });

  it.each([
    ["not JSON", "nope"],
    ["missing page", JSON.stringify({ query: { pages: [{ title: "X", missing: true }] } })],
    ["no extract", wikipediaBody("")],
    ["no revision id", wikipediaBody("text", "abc")],
    ["no pages", JSON.stringify({ query: {} })],
  ])("fails closed on %s", (_name, body) => {
    expect(() => parseWikipediaResponse(body)).toThrow(SourceFetchError);
  });
});

describe("fetchText and lock entries", () => {
  const config: SourcesConfig = parseSourcesConfig({
    version: 1,
    userAgent: "agent/1",
    sources: [
      { id: "wiki-isbn", title: "ISBN", type: "wikipedia", page: "ISBN", url: null, license: "CC BY-SA 4.0", appliesTo: ["*"] },
      { id: "rfc-4291", title: "RFC", type: "rfc", page: null, url: "https://www.rfc-editor.org/rfc/rfc4291.txt", license: "IETF", appliesTo: ["*"] },
    ],
  });

  it("sends the configured user agent and fails on a non-200 answer", async () => {
    const seen: Record<string, string>[] = [];
    const get: HttpGet = async (_url, headers) => {
      seen.push({ ...headers });
      return { status: 503, body: "" };
    };
    await expect(fetchText(config.sources[0]!, get, config.userAgent)).rejects.toThrow(/HTTP 503/);
    expect(seen[0]?.["User-Agent"]).toBe("agent/1");
  });

  it("names an RFC by its number and hashes exactly the stored text", async () => {
    const get: HttpGet = async () => ({ status: 200, body: "RFC text\r\nmore" });
    const spec = config.sources[1]!;
    const fetched = await fetchText(spec, get, config.userAgent);
    expect(fetched.revision).toBe("RFC4291");
    const entry = lockEntryFor(spec, fetched, new Date("2025-02-03T04:05:06.000Z"));
    expect(entry).toMatchObject({ id: "rfc-4291", revision: "RFC4291", retrievedAt: "2025-02-03T04:05:06.000Z", license: "IETF" });
    expect(entry.sha256).toBe(sha256Hex("RFC text\nmore\n"));
    expect(entry.bytes).toBe(Buffer.byteLength("RFC text\nmore\n"));
  });
});

describe("fetchAllSources", () => {
  let root: string;
  beforeEach(() => {
    root = makeTempDir("fetch");
  });
  afterEach(() => removeDir(root));

  const config = parseSourcesConfig({
    version: 1,
    userAgent: "agent/1",
    sources: [{ id: "wiki-isbn", title: "ISBN", type: "wikipedia", page: "ISBN", url: null, license: "L", appliesTo: ["*"] }],
  });

  it("stores the text, returns a lock, and keeps the pinned revision on a second run", async () => {
    let revision = 100;
    let calls = 0;
    const get: HttpGet = async () => {
      calls += 1;
      revision += 1;
      return { status: 200, body: wikipediaBody(`text for ${revision}`, revision) };
    };
    const first = await fetchAllSources({ config, existingLock: null, workRoot: root, httpGet: get, now: () => new Date("2025-01-01T00:00:00Z") });
    expect(first.sources[0]?.revision).toBe("101");
    expect(readFileSync(join(root, "sources", "wiki-isbn.txt"), "utf8")).toBe("text for 101\n");
    const second = await fetchAllSources({ config, existingLock: first, workRoot: root, httpGet: get });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
    const refreshed = await fetchAllSources({ config, existingLock: first, workRoot: root, httpGet: get, refresh: true });
    expect(refreshed.sources[0]?.revision).toBe("102");
  });

  describe("the wikitext format", () => {
    const wikitextConfig = parseSourcesConfig({
      version: 1,
      userAgent: "agent/1",
      sources: [{ id: "wikitext-iso", title: "ISO", type: "wikipedia", format: "wikitext", page: "ISO 3166-1 alpha-2", url: null, license: "CC BY-SA 4.0", appliesTo: ["*"] }],
    });
    const TABLE = '{|\n|-\n! Code !! Name\n|-\n| id="AD" | {{mono|AD}} || [[Andorra]]\n|}';
    const revisionBody = (revid: number): string => JSON.stringify({ query: { pages: [{ pageid: 1, title: "ISO 3166-1 alpha-2", revisions: [{ revid, timestamp: "2025-01-01T00:00:00Z" }] }] } });
    const parseBody = (revid: number, wikitext = TABLE): string => JSON.stringify({ parse: { title: "ISO 3166-1 alpha-2", pageid: 1, revid, wikitext } });

    /** Answers like the API: the revisions query names `current`; a parse call returns the revision it is asked for. */
    function api(current: number, seen: string[] = []): HttpGet {
      return async (url) => {
        seen.push(url);
        const params = new URL(url).searchParams;
        if (params.get("action") === "query") return { status: 200, body: revisionBody(current) };
        return { status: 200, body: parseBody(Number(params.get("oldid"))) };
      };
    }

    it("asks for the current revision first and then for the wikitext of exactly that revision", async () => {
      const seen: string[] = [];
      const fetched = await fetchText(wikitextConfig.sources[0]!, api(555, seen), "agent/1");
      expect(seen).toHaveLength(2);
      expect(wikipediaRevisionUrl("ISO 3166-1 alpha-2")).toBe(seen[0]);
      const parse = new URL(seen[1] ?? "").searchParams;
      expect([parse.get("action"), parse.get("prop"), parse.get("oldid")]).toEqual(["parse", "wikitext", "555"]);
      expect(fetched.revision).toBe("555");
      expect(fetched.url).toBe("https://en.wikipedia.org/w/index.php?title=ISO_3166-1_alpha-2&oldid=555");
      expect(fetched.text.split("\n")).toEqual(["[header] Code | Name", "AD | Andorra", ""]);
    });

    it("records the licence, revision and format in the lock", async () => {
      const spec = wikitextConfig.sources[0]!;
      const entry = lockEntryFor(spec, await fetchText(spec, api(9), "agent/1"), new Date("2025-02-03T04:05:06.000Z"));
      expect(entry).toMatchObject({ id: "wikitext-iso", revision: "9", license: "CC BY-SA 4.0", format: "wikitext" });
      expect(entry.sha256).toBe(sha256Hex("[header] Code | Name\nAD | Andorra\n"));
      expect(parseSourcesLock({ version: 1, sources: [entry] }).sources[0]?.format).toBe("wikitext");
    });

    it("fetches a pinned revision directly and refuses an answer for another revision", async () => {
      const seen: string[] = [];
      const pinned = await fetchText(wikitextConfig.sources[0]!, api(999, seen), "agent/1", "42");
      expect(pinned.revision).toBe("42");
      expect(seen).toHaveLength(1);
      const wrong: HttpGet = async () => ({ status: 200, body: parseBody(43) });
      await expect(fetchText(wikitextConfig.sources[0]!, wrong, "agent/1", "42")).rejects.toThrow(/not the fixed revision 42/);
    });

    it.each([
      ["no parse section", JSON.stringify({ error: {} })],
      ["empty wikitext", parseBody(5, "  ")],
      ["not JSON", "nope"],
    ])("fails closed on %s", async (_name, body) => {
      const get: HttpGet = async (url) => (new URL(url).searchParams.get("action") === "query" ? { status: 200, body: revisionBody(5) } : { status: 200, body });
      await expect(fetchText(wikitextConfig.sources[0]!, get, "agent/1")).rejects.toThrow(SourceFetchError);
    });

    it("fails when the revision query finds no page or no revision", async () => {
      const missing: HttpGet = async () => ({ status: 200, body: JSON.stringify({ query: { pages: [{ title: "X", missing: true }] } }) });
      await expect(fetchText(wikitextConfig.sources[0]!, missing, "agent/1")).rejects.toThrow(/not found/);
      const none: HttpGet = async () => ({ status: 200, body: JSON.stringify({ query: { pages: [{ title: "X", revisions: [] }] } }) });
      await expect(fetchText(wikitextConfig.sources[0]!, none, "agent/1")).rejects.toThrow(/no revision id/);
      expect(wikipediaWikitextUrl("7")).toContain("oldid=7");
    });

    it("keeps the locked revision when the stored text is gone, and moves on only on refresh", async () => {
      const first = await fetchAllSources({ config: wikitextConfig, existingLock: null, workRoot: root, httpGet: api(100) });
      expect(first.sources[0]?.revision).toBe("100");
      rmSync(join(root, "sources", "wikitext-iso.txt"));
      const again = await fetchAllSources({ config: wikitextConfig, existingLock: first, workRoot: root, httpGet: api(200) });
      expect(again.sources[0]?.revision).toBe("100");
      expect(again.sources[0]?.sha256).toBe(first.sources[0]?.sha256);
      const refreshed = await fetchAllSources({ config: wikitextConfig, existingLock: first, workRoot: root, httpGet: api(200), refresh: true });
      expect(refreshed.sources[0]?.revision).toBe("200");
    });

    it("is only allowed for Wikipedia sources and with a known name", () => {
      const base = { id: "a", title: "A", type: "rfc", page: null, url: "https://www.rfc-editor.org/rfc/rfc1.txt", license: "L", appliesTo: ["X"] };
      expect(() => parseSourcesConfig({ version: 1, userAgent: "a/1", sources: [{ ...base, format: "wikitext" }] })).toThrow(SourcesConfigError);
      expect(() => parseSourcesConfig({ version: 1, userAgent: "a/1", sources: [{ ...base, type: "wikipedia", page: "A", url: null, format: "html" }] })).toThrow(SourcesConfigError);
      expect(parseSourcesConfig({ version: 1, userAgent: "a/1", sources: [{ ...base, type: "wikipedia", page: "A", url: null }] }).sources[0]?.format).toBe("plain");
    });
  });

  it("refetches when the stored text no longer matches the lock", async () => {
    const get: HttpGet = async () => ({ status: 200, body: wikipediaBody("fresh", 7) });
    const first = await fetchAllSources({ config, existingLock: null, workRoot: root, httpGet: get });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "sources", "wiki-isbn.txt"), "tampered\n");
    const again = await fetchAllSources({ config, existingLock: first, workRoot: root, httpGet: get });
    expect(readFileSync(join(root, "sources", "wiki-isbn.txt"), "utf8")).toBe("fresh\n");
    expect(again.sources[0]?.sha256).toBe(first.sources[0]?.sha256);
  });
});
