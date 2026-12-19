/** Small text formatters shared by the Gazette sections. */
import type { Quotient } from "../pipeline/report.js";

/** The label of the campaign's total cost, and what the total is made of. */
export const COST_LABEL = "Campaign ledger cost";
export const COST_QUALIFIER = "(Writer: Tirion local estimates; Triager and Auditor: provider-reported)";

export function usd(value: number, digits = 4): string {
  return `$${value.toFixed(digits)}`;
}

export function quotientUsd(value: Quotient, digits = 4): string {
  return value === "undefined" ? "undefined" : usd(value, digits);
}

export function quotientNumber(value: Quotient, digits = 1): string {
  return value === "undefined" ? "undefined" : value.toFixed(digits);
}

/** "1 h 02 min 03 s", "4 min 05 s" or "12.5 s". */
export function duration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "unknown";
  if (totalSeconds < 60) return `${totalSeconds.toFixed(totalSeconds < 10 ? 1 : 0)} s`;
  const whole = Math.round(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  const mm = String(minutes).padStart(hours > 0 ? 2 : 1, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours} h ${mm} min ${ss} s` : `${mm} min ${ss} s`;
}

/** An ISO timestamp without milliseconds, e.g. "2026-05-01T10:00:00Z". */
export function stamp(iso: string | null): string {
  return iso === null ? "n/a" : iso.replace(/\.\d+Z$/, "Z");
}

/** Text cut to `max` characters, with an ellipsis, on one line. */
export function clip(text: string, max = 400): string {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The part after the last "." (a class's simple name or a mutator's short name). */
export function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Seconds from one ISO timestamp to another, or null when either is not a date. */
export function secondsBetween(fromIso: string, toIso: string): number | null {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  return Number.isNaN(from) || Number.isNaN(to) ? null : (to - from) / 1000;
}

/** A JUnit test id reduced to `Class#method` when it has the engine form; any other text is returned unchanged. */
export function testLabel(raw: string): string {
  const method = /\[method:([^\]]+)\]/.exec(raw)?.[1];
  const cls = /\[class:([^\]]+)\]/.exec(raw)?.[1];
  if (method === undefined) return raw;
  return cls === undefined ? method : `${lastSegment(cls)}#${method}`;
}
