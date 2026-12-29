// Vendored from https://github.com/YUINO-INC/pomi-a2a (src/jcs.ts), commit e3e8fe98e3133a1075c725a89f1628bbf31df835.
// Copyright 2026 YUINO Inc. Apache-2.0, see ./LICENSE. Modified for Handsel: see /NOTICE.
/**
 * Deterministic JSON Canonicalization Scheme (RFC 8785) for A2A 8.4 Agent Card signatures.
 */

function compareUtf16(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Serializes a JSON value into deterministic RFC 8785 canonical JSON text. */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean" || kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new TypeError("Non-finite numbers are not valid in RFC 8785 JSON");
    }
    return Object.is(num, -0) ? "0" : JSON.stringify(num);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJson(item))).join(",")}]`;
  }
  if (kind === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareUtf16(a, b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
  }
  throw new TypeError(`Unsupported JSON value type: ${kind}`);
}

function isEmptyValue(value: unknown): boolean {
  if (value === "" || value === null || value === undefined) return true;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

/** Strips empty strings, nulls, and empty containers for A2A 8.4 canonicalization compatibility. */
export function pruneEmptyValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(pruneEmptyValues).filter((item) => !isEmptyValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = pruneEmptyValues(val);
      if (!isEmptyValue(cleaned)) out[key] = cleaned;
    }
    return out;
  }
  return value;
}
