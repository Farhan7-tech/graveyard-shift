/**
 * Fetches the public reference texts. The HTTP call is injected so the parsing and the lock entry can be
 * tested offline. Wikipedia pages come through the API's plain-text extract together with the revision id
 * of the same response, so the recorded revision is the one the text belongs to.
 */
import { isRecord } from "../json.js";
import { sha256Hex, type LockEntry, type SourceSpec } from "./config.js";
import { wikitextToText } from "./wikitext.js";

export class SourceFetchError extends Error {
  override readonly name = "SourceFetchError";
}

export interface HttpResponse {
  readonly status: number;
  readonly body: string;
}

export type HttpGet = (url: string, headers: Readonly<Record<string, string>>) => Promise<HttpResponse>;

const WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php";
const REQUEST_TIMEOUT_MS = 60_000;

/** The platform `fetch` with a timeout. Redirects are followed by the platform. */
export const defaultHttpGet: HttpGet = async (url, headers) => {
  const response = await fetch(url, { headers: { ...headers }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return { status: response.status, body: await response.text() };
};

export function wikipediaApiUrl(page: string): string {
  const query = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    redirects: "1",
    prop: "extracts|revisions",
    explaintext: "1",
    exsectionformat: "plain",
    rvprop: "ids|timestamp",
    titles: page,
  });
  return `${WIKIPEDIA_API}?${query.toString()}`;
}

/** The API call that names the page's current revision (used once, to fix the revision before the text is read). */
export function wikipediaRevisionUrl(page: string): string {
  const query = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    redirects: "1",
    prop: "revisions",
    rvprop: "ids|timestamp",
    titles: page,
  });
  return `${WIKIPEDIA_API}?${query.toString()}`;
}

/** The API call that returns the wikitext of exactly one revision. */
export function wikipediaWikitextUrl(revision: string): string {
  const query = new URLSearchParams({ action: "parse", format: "json", formatversion: "2", prop: "wikitext", oldid: revision });
  return `${WIKIPEDIA_API}?${query.toString()}`;
}

function permalink(title: string, revid: number | string): string {
  const query = new URLSearchParams({ title: title.replaceAll(" ", "_"), oldid: String(revid) });
  return `https://en.wikipedia.org/w/index.php?${query.toString()}`;
}

function parseJson(body: string, what: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new SourceFetchError(`The Wikipedia API answer (${what}) is not JSON.`);
  }
}

/** The page title and current revision id out of a revisions query. */
export function parseRevisionResponse(body: string): { readonly title: string; readonly revision: string } {
  const parsed = parseJson(body, "revision");
  const query = isRecord(parsed) ? parsed["query"] : undefined;
  const pages = isRecord(query) ? query["pages"] : undefined;
  const page = Array.isArray(pages) && pages.length === 1 ? (pages[0] as unknown) : undefined;
  if (!isRecord(page) || page["missing"] === true) throw new SourceFetchError("The Wikipedia page was not found.");
  const revisions = page["revisions"];
  const revision = Array.isArray(revisions) ? (revisions[0] as unknown) : undefined;
  const revid = isRecord(revision) ? revision["revid"] : undefined;
  if (typeof page["title"] !== "string") throw new SourceFetchError("The Wikipedia answer has no page title.");
  if (typeof revid !== "number" || !Number.isSafeInteger(revid) || revid <= 0) throw new SourceFetchError("The Wikipedia answer has no revision id.");
  return { title: page["title"], revision: String(revid) };
}

/** Reads the wikitext of a parse answer. It must be the revision that was asked for. */
export function parseWikitextResponse(body: string, expectedRevision: string): FetchedText {
  const parsed = parseJson(body, "wikitext");
  const parse = isRecord(parsed) ? parsed["parse"] : undefined;
  if (!isRecord(parse)) throw new SourceFetchError("The Wikipedia parse answer has no parse section.");
  const { title, revid, wikitext } = parse;
  if (typeof title !== "string" || typeof wikitext !== "string" || wikitext.trim() === "") {
    throw new SourceFetchError("The Wikipedia parse answer has no page title or wikitext.");
  }
  if (String(revid) !== expectedRevision) {
    throw new SourceFetchError(`The Wikipedia parse answer is for revision ${String(revid)}, not the fixed revision ${expectedRevision}.`);
  }
  const text = wikitextToText(wikitext);
  if (text.trim() === "") throw new SourceFetchError("The wikitext has no readable text.");
  return { text, url: permalink(title, expectedRevision), revision: expectedRevision };
}

export interface FetchedText {
  readonly text: string;
  readonly url: string;
  readonly revision: string;
}

function normaliseNewlines(raw: string): string {
  const unified = raw.replace(/\r\n?/g, "\n");
  return unified.endsWith("\n") ? unified : `${unified}\n`;
}

/** Reads the extract and revision out of an API response. Anything missing is an error. */
export function parseWikipediaResponse(body: string): FetchedText {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SourceFetchError("The Wikipedia API answer is not JSON.");
  }
  const query = isRecord(parsed) ? parsed["query"] : undefined;
  const pages = isRecord(query) ? query["pages"] : undefined;
  const page = Array.isArray(pages) && pages.length === 1 ? (pages[0] as unknown) : undefined;
  if (!isRecord(page) || page["missing"] === true) throw new SourceFetchError("The Wikipedia page was not found.");
  const title = page["title"];
  const extract = page["extract"];
  const revisions = page["revisions"];
  const revision = Array.isArray(revisions) ? (revisions[0] as unknown) : undefined;
  const revid = isRecord(revision) ? revision["revid"] : undefined;
  if (typeof title !== "string" || typeof extract !== "string" || extract.trim() === "") {
    throw new SourceFetchError("The Wikipedia answer has no page title or text.");
  }
  if (typeof revid !== "number" || !Number.isSafeInteger(revid) || revid <= 0) {
    throw new SourceFetchError("The Wikipedia answer has no revision id.");
  }
  return {
    text: normaliseNewlines(extract),
    url: permalink(title, revid),
    revision: String(revid),
  };
}

function rfcIdentifier(url: string): string {
  const match = /\/(rfc\d+)\.txt$/.exec(url);
  if (match?.[1] === undefined) throw new SourceFetchError(`Cannot name the RFC behind ${url}.`);
  return match[1].toUpperCase();
}

async function getOk(httpGet: HttpGet, url: string, userAgent: string): Promise<string> {
  const response = await httpGet(url, { "User-Agent": userAgent, Accept: "*/*" });
  if (response.status !== 200) throw new SourceFetchError(`GET ${url} answered HTTP ${response.status}.`);
  return response.body;
}

/** The wikitext of one fixed revision: the pinned one when given, otherwise the page's current revision (read first). */
async function fetchWikitext(spec: SourceSpec, page: string, httpGet: HttpGet, userAgent: string, pinnedRevision: string | undefined): Promise<FetchedText> {
  const revision = pinnedRevision ?? parseRevisionResponse(await getOk(httpGet, wikipediaRevisionUrl(page), userAgent)).revision;
  try {
    return parseWikitextResponse(await getOk(httpGet, wikipediaWikitextUrl(revision), userAgent), revision);
  } catch (error) {
    if (error instanceof SourceFetchError) throw new SourceFetchError(`Source ${spec.id}: ${error.message}`);
    throw error;
  }
}

/**
 * Fetches one reference text. For a wikitext source `pinnedRevision` (from the lock) is fetched again as it was, so a
 * missing stored text comes back from the same revision and not from whatever the page says today.
 */
export async function fetchText(spec: SourceSpec, httpGet: HttpGet, userAgent: string, pinnedRevision?: string): Promise<FetchedText> {
  if (spec.type === "wikipedia") {
    if (spec.page === null) throw new SourceFetchError(`Source ${spec.id} names no page.`);
    if (spec.format === "wikitext") return fetchWikitext(spec, spec.page, httpGet, userAgent, pinnedRevision);
    return parseWikipediaResponse(await getOk(httpGet, wikipediaApiUrl(spec.page), userAgent));
  }
  if (spec.url === null) throw new SourceFetchError(`Source ${spec.id} names no URL.`);
  const body = await getOk(httpGet, spec.url, userAgent);
  if (body.trim() === "") throw new SourceFetchError(`GET ${spec.url} returned no text.`);
  return { text: normaliseNewlines(body), url: spec.url, revision: rfcIdentifier(spec.url) };
}

/** The lock entry for a fetched text. The hash covers exactly the text that is stored. */
export function lockEntryFor(spec: SourceSpec, fetched: FetchedText, retrievedAt: Date): LockEntry {
  return {
    id: spec.id,
    url: fetched.url,
    revision: fetched.revision,
    retrievedAt: retrievedAt.toISOString(),
    sha256: sha256Hex(fetched.text),
    license: spec.license,
    bytes: Buffer.byteLength(fetched.text, "utf8"),
    format: spec.format ?? "plain",
  };
}
