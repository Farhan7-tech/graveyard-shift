/**
 * Strict readers for config/sources.json (what to fetch and which target classes it applies to) and
 * config/sources.lock.json (what was fetched: revision, time, hash, license). Unknown keys, wrong types and
 * duplicate ids are errors: a reference text that cannot be pinned must not be used as evidence.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../json.js";

export class SourcesConfigError extends Error {
  override readonly name = "SourcesConfigError";
}

export const SOURCE_TYPES = ["wikipedia", "rfc"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/** "plain": the API's plain-text extract (no tables). "wikitext": the fixed revision's wikitext as readable text, one table row per line. */
export const SOURCE_FORMATS = ["plain", "wikitext"] as const;
export type SourceFormat = (typeof SOURCE_FORMATS)[number];

export interface SourceSpec {
  readonly id: string;
  readonly title: string;
  readonly type: SourceType;
  /** English Wikipedia page title (type wikipedia). */
  readonly page: string | null;
  /** Plain-text URL (type rfc). */
  readonly url: string | null;
  readonly license: string;
  /** Wikipedia sources only; absent means "plain". */
  readonly format?: SourceFormat;
  /** Simple or fully qualified target class names, or "*" for all. */
  readonly appliesTo: readonly string[];
}

export interface SourcesConfig {
  readonly version: 1;
  readonly userAgent: string;
  readonly sources: readonly SourceSpec[];
}

export interface LockEntry {
  readonly id: string;
  readonly url: string;
  /** Wikipedia revision id, or the RFC identifier. */
  readonly revision: string;
  readonly retrievedAt: string;
  readonly sha256: string;
  readonly license: string;
  readonly bytes: number;
  /** How the stored text was made; absent in locks written before the field existed (plain). */
  readonly format?: SourceFormat;
}

export interface SourcesLock {
  readonly version: 1;
  readonly sources: readonly LockEntry[];
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const RFC_HOST_PREFIX = "https://www.rfc-editor.org/";

function fail(path: string, message: string): never {
  throw new SourcesConfigError(`${path}: ${message}`);
}

function object(value: unknown, path: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) return fail(path, "expected an object");
  const missing = keys.filter((k) => !Object.hasOwn(value, k));
  if (missing.length > 0) fail(path, `missing field(s) ${missing.join(", ")}`);
  const extra = Object.keys(value).filter((k) => !keys.includes(k) && !optional.includes(k));
  if (extra.length > 0) fail(path, `unexpected field(s) ${extra.join(", ")}`);
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) {
    return fail(path, "expected a non-empty string without surrounding whitespace");
  }
  return value;
}

function nullableText(value: unknown, path: string): string | null {
  return value === null ? null : text(value, path);
}

function stringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) return fail(path, "expected a non-empty array");
  return value.map((v, i) => text(v, `${path}[${i}]`));
}

function readFormat(value: unknown, path: string): SourceFormat {
  if (typeof value !== "string" || !(SOURCE_FORMATS as readonly string[]).includes(value)) {
    return fail(path, `expected one of ${SOURCE_FORMATS.join(", ")}`);
  }
  return value as SourceFormat;
}

function readSpec(value: unknown, path: string): SourceSpec {
  const o = object(value, path, ["id", "title", "type", "page", "url", "license", "appliesTo"], ["format"]);
  const format = Object.hasOwn(o, "format") ? readFormat(o["format"], `${path}.format`) : "plain";
  const id = text(o["id"], `${path}.id`);
  if (!ID_PATTERN.test(id)) fail(`${path}.id`, "must be lowercase letters, digits and dashes");
  const type = o["type"];
  if (typeof type !== "string" || !(SOURCE_TYPES as readonly string[]).includes(type)) {
    fail(`${path}.type`, `expected one of ${SOURCE_TYPES.join(", ")}`);
  }
  const page = nullableText(o["page"], `${path}.page`);
  const url = nullableText(o["url"], `${path}.url`);
  if (type === "wikipedia" && (page === null || url !== null)) fail(path, "a wikipedia source needs page and no url");
  if (type === "rfc") {
    if (url === null || page !== null) fail(path, "an rfc source needs url and no page");
    if (!url.startsWith(RFC_HOST_PREFIX)) fail(`${path}.url`, `must start with ${RFC_HOST_PREFIX}`);
  }
  if (format !== "plain" && type !== "wikipedia") fail(`${path}.format`, `${format} is only available for a wikipedia source`);
  return {
    id,
    title: text(o["title"], `${path}.title`),
    type: type as SourceType,
    page,
    url,
    license: text(o["license"], `${path}.license`),
    format,
    appliesTo: stringList(o["appliesTo"], `${path}.appliesTo`),
  };
}

function assertUniqueIds(ids: readonly string[], path: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) fail(path, `duplicate id ${JSON.stringify(id)}`);
    seen.add(id);
  }
}

export function parseSourcesConfig(input: unknown): SourcesConfig {
  const o = object(input, "sources config", ["version", "userAgent", "sources"]);
  if (o["version"] !== 1) fail("sources config.version", "expected 1");
  const list = o["sources"];
  if (!Array.isArray(list) || list.length === 0) return fail("sources config.sources", "expected a non-empty array");
  const sources = list.map((s, i) => readSpec(s, `sources[${i}]`));
  assertUniqueIds(sources.map((s) => s.id), "sources");
  return { version: 1, userAgent: text(o["userAgent"], "sources config.userAgent"), sources };
}

function readLockEntry(value: unknown, path: string): LockEntry {
  const o = object(value, path, ["id", "url", "revision", "retrievedAt", "sha256", "license", "bytes"], ["format"]);
  const sha = text(o["sha256"], `${path}.sha256`);
  if (!/^[0-9a-f]{64}$/.test(sha)) fail(`${path}.sha256`, "expected 64 lowercase hex characters");
  const bytes = o["bytes"];
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) fail(`${path}.bytes`, "expected an integer");
  return {
    id: text(o["id"], `${path}.id`),
    url: text(o["url"], `${path}.url`),
    revision: text(o["revision"], `${path}.revision`),
    retrievedAt: text(o["retrievedAt"], `${path}.retrievedAt`),
    sha256: sha,
    license: text(o["license"], `${path}.license`),
    bytes: bytes as number,
    ...(Object.hasOwn(o, "format") ? { format: readFormat(o["format"], `${path}.format`) } : {}),
  };
}

export function parseSourcesLock(input: unknown): SourcesLock {
  const o = object(input, "sources lock", ["version", "sources"]);
  if (o["version"] !== 1) fail("sources lock.version", "expected 1");
  const list = o["sources"];
  if (!Array.isArray(list)) return fail("sources lock.sources", "expected an array");
  const sources = list.map((s, i) => readLockEntry(s, `lock.sources[${i}]`));
  assertUniqueIds(sources.map((s) => s.id), "lock.sources");
  return { version: 1, sources };
}

/** True when `appliesTo` names the class (by simple name, full name or "*"). */
export function appliesToClass(appliesTo: readonly string[], className: string): boolean {
  const simple = className.slice(className.lastIndexOf(".") + 1);
  return appliesTo.some((entry) => entry === "*" || entry === className || entry === simple);
}
