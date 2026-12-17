import { createHash } from "node:crypto";

/** The parts of a mutation that identify it across runs. The source line is display only. */
export interface MutationIdentityParts {
  readonly mutatedClass: string;
  readonly mutatedMethod: string;
  readonly methodDescription: string;
  readonly indexes: readonly number[];
  readonly mutator: string;
}

export const SHORT_ID_LENGTH = 10;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Canonical JSON of [class, method, descriptor, bytecode indexes, mutator].
 * A JSON array has a fixed element order and no insignificant whitespace, so the text is canonical.
 */
export function canonicalIdentityJson(parts: MutationIdentityParts): string {
  return JSON.stringify([
    parts.mutatedClass,
    parts.mutatedMethod,
    parts.methodDescription,
    [...parts.indexes],
    parts.mutator,
  ]);
}

/** Full mutation key: lowercase sha256 hex of the canonical identity JSON. */
export function mutationKey(parts: MutationIdentityParts): string {
  return sha256Hex(canonicalIdentityJson(parts));
}

/** Short id for display. Never use it as a key. */
export function shortId(key: string, length: number = SHORT_ID_LENGTH): string {
  return key.slice(0, length);
}
