import { createHash } from "node:crypto";
import { compareCodeUnits } from "../compare.js";

/**
 * Serializes a JSON-compatible value with object keys sorted at every level, so equal
 * values always give equal text. `undefined` object members are dropped, as in JSON.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCodeUnits)) {
      const member = record[key];
      if (member !== undefined) {
        sorted[key] = sortKeys(member);
      }
    }
    return sorted;
  }
  return value;
}

/** Lowercase hex SHA-256 of text (UTF-8) or bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Stable work item id: "wi_" plus the first 16 hex characters of the SHA-256 of the
 * canonical JSON of the campaign id and the item key. The same input always gives the same id.
 */
export function workItemId(campaignId: string, key: string): string {
  return `wi_${sha256Hex(canonicalJson({ campaign: campaignId, key })).slice(0, 16)}`;
}

/** Omega thread id of a work item's workflow: "<campaign>:<item id>". */
export function threadId(campaignId: string, itemId: string): string {
  return `${campaignId}:${itemId}`;
}
