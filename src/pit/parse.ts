import { XMLParser, XMLValidator } from "fast-xml-parser";
import { compareCodeUnits } from "../compare.js";
import { mutationKey, shortId } from "./identity.js";

/** Every status PIT 1.31 can write. Each one stays distinct; an unknown status is a parse error. */
export const MUTATION_STATUSES = [
  "KILLED",
  "SURVIVED",
  "NO_COVERAGE",
  "TIMED_OUT",
  "NON_VIABLE",
  "MEMORY_ERROR",
  "RUN_ERROR",
  "NOT_STARTED",
  "STARTED",
] as const;

export type MutationStatus = (typeof MUTATION_STATUSES)[number];

export interface PitMutation {
  /** sha256 hex over [class, method, descriptor, indexes, mutator]. */
  readonly key: string;
  readonly sourceFile: string;
  readonly mutatedClass: string;
  readonly mutatedMethod: string;
  readonly methodDescription: string;
  /** Display only; not part of the key. */
  readonly lineNumber: number;
  readonly mutator: string;
  readonly indexes: readonly number[];
  readonly blocks: readonly number[];
  readonly status: MutationStatus;
  readonly detected: boolean;
  readonly numberOfTestsRun: number;
  readonly killingTests: readonly string[];
  readonly succeedingTests: readonly string[];
  readonly description: string;
}

export interface PitReport {
  /** The `partial` attribute of the root element, or null when absent. */
  readonly partial: boolean | null;
  readonly mutations: readonly PitMutation[];
  /** Element or `@attribute` names this parser does not know. Reported, never silently dropped. */
  readonly unknownFields: readonly string[];
}

export class PitParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PitParseError";
  }
}

const STATUS_SET: ReadonlySet<string> = new Set(MUTATION_STATUSES);
const ARRAY_TAGS: ReadonlySet<string> = new Set(["mutation", "index", "block"]);
const REQUIRED_FIELDS = [
  "sourceFile",
  "mutatedClass",
  "mutatedMethod",
  "methodDescription",
  "lineNumber",
  "mutator",
  "indexes",
  "blocks",
  "killingTests",
  "succeedingTests",
  "description",
] as const;
const KNOWN_ATTRIBUTES: ReadonlySet<string> = new Set(["detected", "status", "numberOfTestsRun"]);
const ATTR = "@_";
const TEXT = "#text";

type XmlNode = Record<string, unknown>;

function isNode(value: unknown): value is XmlNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/**
 * fast-xml-parser decodes the five predefined entities but not numeric character references.
 * Rewrite each reference in a single pass so `&amp;#38;` stays the literal text `&#38;`.
 */
function normalizeCharRefs(xml: string): string {
  return xml.replace(/&#(x[0-9A-Fa-f]+|\d+);/g, (_match, body: string) => {
    const cp = body.startsWith("x") ? Number.parseInt(body.slice(1), 16) : Number.parseInt(body, 10);
    if (!Number.isSafeInteger(cp) || !isXmlChar(cp)) {
      throw new PitParseError(`invalid character reference &#${body};`);
    }
    switch (cp) {
      case 0x26:
        return "&amp;";
      case 0x3c:
        return "&lt;";
      case 0x3e:
        return "&gt;";
      case 0x22:
        return "&quot;";
      case 0x27:
        return "&apos;";
      default:
        return String.fromCodePoint(cp);
    }
  });
}

function assertWellFormed(xml: string): void {
  if (xml.trim() === "") {
    throw new PitParseError("empty report");
  }
  if (/<!DOCTYPE/i.test(xml)) {
    throw new PitParseError("DOCTYPE declarations are not accepted");
  }
  if (xml.includes("<![CDATA[")) {
    throw new PitParseError("CDATA sections are not accepted");
  }
  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    const { code, msg, line } = validation.err;
    throw new PitParseError(`malformed or truncated XML (${code}, line ${line}): ${msg}`);
  }
}

function assertOnlyWhitespaceText(node: XmlNode, where: string): void {
  const text = node[TEXT];
  if (text === undefined) {
    return;
  }
  if (typeof text !== "string" || !/^\s*$/.test(text)) {
    throw new PitParseError(`${where}: unexpected text content`);
  }
}

function field(node: XmlNode, name: string, where: string): string {
  const value = node[name];
  if (value === undefined) {
    throw new PitParseError(`${where}: missing required <${name}>`);
  }
  if (typeof value !== "string") {
    throw new PitParseError(`${where}: <${name}> must appear once and hold plain text only`);
  }
  return value;
}

function attribute(node: XmlNode, name: string, where: string): string {
  const value = node[ATTR + name];
  if (typeof value !== "string") {
    throw new PitParseError(`${where}: missing required attribute ${name}`);
  }
  return value;
}

function integer(text: string, label: string, where: string, allowNegative = false): number {
  const pattern = allowNegative ? /^-?\d+$/ : /^\d+$/;
  const value = Number(text);
  if (!pattern.test(text) || !Number.isSafeInteger(value)) {
    throw new PitParseError(`${where}: ${label} is not an integer: ${JSON.stringify(text)}`);
  }
  return value;
}

function integerList(node: XmlNode, name: string, child: string, where: string): number[] {
  const value = node[name];
  if (value === undefined) {
    throw new PitParseError(`${where}: missing required <${name}>`);
  }
  if (value === "") {
    return [];
  }
  if (!isNode(value)) {
    throw new PitParseError(`${where}: <${name}> must hold <${child}> elements only`);
  }
  assertOnlyWhitespaceText(value, `${where} <${name}>`);
  for (const k of Object.keys(value)) {
    if (k !== child && k !== TEXT) {
      throw new PitParseError(`${where}: unexpected <${k}> in <${name}>`);
    }
  }
  const items = value[child];
  if (items === undefined) {
    return [];
  }
  if (!Array.isArray(items)) {
    throw new PitParseError(`${where}: <${name}> is malformed`);
  }
  return items.map((item: unknown) => {
    if (typeof item !== "string") {
      throw new PitParseError(`${where}: <${child}> must hold plain text`);
    }
    return integer(item, `<${child}>`, where);
  });
}

/**
 * PIT joins test names with "|". A test name that itself contains "|" cannot be told apart from two names,
 * so the split is verbatim and nothing is dropped.
 */
function testList(text: string): string[] {
  return text === "" ? [] : text.split("|");
}

/** Records attributes and child elements of a <mutation> that this parser does not know. */
function collectUnknownMutationFields(raw: XmlNode, unknown: Set<string>): void {
  for (const k of Object.keys(raw)) {
    if (k === TEXT) {
      continue;
    }
    if (!k.startsWith(ATTR)) {
      if (!(REQUIRED_FIELDS as readonly string[]).includes(k)) {
        unknown.add(k);
      }
    } else if (!KNOWN_ATTRIBUTES.has(k.slice(ATTR.length))) {
      unknown.add(`@${k.slice(ATTR.length)}`);
    }
  }
}

function parseStatus(status: string, where: string): MutationStatus {
  if (!STATUS_SET.has(status)) {
    throw new PitParseError(`${where}: unknown status ${JSON.stringify(status)}`);
  }
  return status as MutationStatus;
}

function nonEmptyField(node: XmlNode, name: string, where: string): string {
  const value = field(node, name, where);
  if (value === "") {
    throw new PitParseError(`${where}: <${name}> is empty`);
  }
  return value;
}

function parseMutation(raw: unknown, position: number, unknown: Set<string>): PitMutation {
  const where = `mutation #${position}`;
  if (!isNode(raw)) {
    throw new PitParseError(`${where}: empty element, every field is missing`);
  }
  assertOnlyWhitespaceText(raw, where);
  collectUnknownMutationFields(raw, unknown);

  const status = parseStatus(attribute(raw, "status", where), where);
  const detectedText = attribute(raw, "detected", where);
  if (detectedText !== "true" && detectedText !== "false") {
    throw new PitParseError(`${where}: detected must be true or false, got ${JSON.stringify(detectedText)}`);
  }
  const numberOfTestsRun = integer(attribute(raw, "numberOfTestsRun", where), "numberOfTestsRun", where);

  const mutatedClass = nonEmptyField(raw, "mutatedClass", where);
  const mutatedMethod = nonEmptyField(raw, "mutatedMethod", where);
  const methodDescription = nonEmptyField(raw, "methodDescription", where);
  const mutator = nonEmptyField(raw, "mutator", where);
  const indexes = integerList(raw, "indexes", "index", where);
  if (indexes.length === 0) {
    throw new PitParseError(`${where}: <indexes> is empty, so the mutation has no identity`);
  }
  const blocks = integerList(raw, "blocks", "block", where);

  return {
    key: mutationKey({ mutatedClass, mutatedMethod, methodDescription, indexes, mutator }),
    sourceFile: field(raw, "sourceFile", where),
    mutatedClass,
    mutatedMethod,
    methodDescription,
    lineNumber: integer(field(raw, "lineNumber", where), "<lineNumber>", where, true),
    mutator,
    indexes,
    blocks,
    status,
    detected: detectedText === "true",
    numberOfTestsRun,
    killingTests: testList(field(raw, "killingTests", where)),
    succeedingTests: testList(field(raw, "succeedingTests", where)),
    description: field(raw, "description", where),
  };
}

/**
 * Strictly parse a PIT mutations.xml written with the full mutation matrix.
 * Names are never trimmed or coerced (`<init>` stays `<init>`), entities are decoded, and every
 * malformed input (truncated file, unknown status, missing field, duplicate key) throws.
 */
export function parseMutationsXml(xml: string): PitReport {
  const source = xml.startsWith("\ufeff") ? xml.slice(1) : xml;
  assertWellFormed(source);
  const normalized = normalizeCharRefs(source);

  const root = findRoot(parseXmlDocument(normalized));
  const unknown = new Set<string>();
  const { partial, rawMutations } = readRoot(root, unknown);
  const mutations = parseMutationList(rawMutations, unknown);
  return { partial, mutations, unknownFields: [...unknown].sort(compareCodeUnits) };
}

/**
 * Why a parsed report cannot be trusted as a complete run, or null when it can.
 *
 * The root attribute `partial` is NOT a completeness signal: PIT 1.31 writes `partial="true"` into every XML report of
 * its command line, including complete ones (their counts match PIT's own console summary). So it is ignored here.
 * Truncated XML is already rejected by the parser. A report is incomplete when it holds no mutation at all, or any
 * mutation that never finished (NOT_STARTED or STARTED).
 */
export function pitReportProblem(report: PitReport): string | null {
  if (report.mutations.length === 0) return "the PIT report holds no mutations";
  const unfinished = report.mutations.filter((m) => m.status === "NOT_STARTED" || m.status === "STARTED").length;
  if (unfinished > 0) return `the PIT report is incomplete: ${unfinished} mutation(s) are NOT_STARTED or STARTED`;
  return null;
}

function parseXmlDocument(xml: string): unknown {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: ATTR,
    textNodeName: TEXT,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: true,
    isArray: (name, _path, _leaf, isAttribute) => !isAttribute && ARRAY_TAGS.has(name),
  });
  try {
    return parser.parse(xml);
  } catch (error) {
    throw new PitParseError(`XML parser failure: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The <mutations> element of a parsed document; nothing but it and the XML declaration may sit at the top. */
function findRoot(doc: unknown): unknown {
  if (!isNode(doc)) {
    throw new PitParseError("report has no root element");
  }
  for (const k of Object.keys(doc)) {
    if (k !== "mutations" && k !== "?xml") {
      throw new PitParseError(`unexpected top-level node <${k}>`);
    }
  }
  const root = doc["mutations"];
  if (root === undefined) {
    throw new PitParseError("root element <mutations> not found");
  }
  return root;
}

function parsePartial(value: unknown): boolean {
  if (value !== "true" && value !== "false") {
    throw new PitParseError(`<mutations>: partial must be true or false, got ${JSON.stringify(value)}`);
  }
  return value === "true";
}

/** Reads the attributes of <mutations> and returns its `partial` flag and its raw <mutation> elements. */
function readRoot(root: unknown, unknown: Set<string>): { partial: boolean | null; rawMutations: unknown[] } {
  if (root === "") {
    return { partial: null, rawMutations: [] };
  }
  if (!isNode(root)) {
    throw new PitParseError("<mutations> holds unexpected text");
  }
  assertOnlyWhitespaceText(root, "<mutations>");
  let partial: boolean | null = null;
  for (const k of Object.keys(root)) {
    if (k === "mutation" || k === TEXT) {
      continue;
    }
    if (k === `${ATTR}partial`) {
      partial = parsePartial(root[k]);
    } else if (k.startsWith(ATTR)) {
      unknown.add(`@${k.slice(ATTR.length)}`);
    } else {
      throw new PitParseError(`<mutations>: unexpected child <${k}>`);
    }
  }
  const list = root["mutation"];
  if (list === undefined) {
    return { partial, rawMutations: [] };
  }
  if (!Array.isArray(list)) {
    throw new PitParseError("<mutations>: malformed mutation list");
  }
  return { partial, rawMutations: list };
}

/** Parses every raw <mutation>; a repeated mutation key is an error. */
function parseMutationList(rawMutations: readonly unknown[], unknown: Set<string>): PitMutation[] {
  const seen = new Map<string, number>();
  return rawMutations.map((raw, i) => {
    const mutation = parseMutation(raw, i + 1, unknown);
    const first = seen.get(mutation.key);
    if (first !== undefined) {
      throw new PitParseError(
        `duplicate mutation key ${shortId(mutation.key)}: mutation #${i + 1} repeats mutation #${first}`,
      );
    }
    seen.set(mutation.key, i + 1);
    return mutation;
  });
}
