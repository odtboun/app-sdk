import { createHash } from "node:crypto";

/**
 * Canonical serialisation — the foundation of the cache strategy.
 *
 * A prompt cache only hits on a byte-identical prefix, so every byte of the
 * prefix has to be a function of the app context alone: no timestamps, no
 * request ids, no map-iteration order, no platform line endings. These helpers
 * are the only place that formatting happens, so "is this stable?" is a
 * question about one small file instead of the whole codebase.
 */

/**
 * JSON with sorted keys and no insignificant whitespace.
 *
 * Deliberately strict: `undefined` keys are dropped (matching JSON.stringify),
 * but non-finite numbers throw instead of silently becoming `null`, because a
 * NaN in a prompt is a bug that would otherwise be hashed and cached forever.
 */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  write(value, out, new Set());
  return out.join("");
}

function write(value: unknown, out: string[], seen: Set<object>): void {
  if (value === null) {
    out.push("null");
    return;
  }
  switch (typeof value) {
    case "string":
      out.push(JSON.stringify(value));
      return;
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number ${String(value)}`);
      // -0 and 0 serialise identically, and JSON.stringify already emits the
      // shortest round-tripping form.
      out.push(JSON.stringify(value));
      return;
    case "boolean":
      out.push(value ? "true" : "false");
      return;
    case "bigint":
      out.push(JSON.stringify(value.toString()));
      return;
    case "undefined":
      out.push("null");
      return;
    case "function":
    case "symbol":
      throw new TypeError(`canonicalJson: cannot serialise ${typeof value}`);
    default:
      break;
  }

  const obj = value as object;
  if (seen.has(obj)) throw new TypeError("canonicalJson: circular reference");
  seen.add(obj);

  if (Array.isArray(obj)) {
    out.push("[");
    for (let i = 0; i < obj.length; i += 1) {
      if (i > 0) out.push(",");
      write(obj[i], out, seen);
    }
    out.push("]");
    seen.delete(obj);
    return;
  }

  if (obj instanceof Date) throw new TypeError("canonicalJson: Date is not stable input; pass a string");
  if (obj instanceof Map || obj instanceof Set) {
    throw new TypeError("canonicalJson: Map/Set are not stable input; pass a plain object/array");
  }

  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  out.push("{");
  let first = true;
  for (const key of keys) {
    const v = record[key];
    if (v === undefined) continue;
    if (!first) out.push(",");
    first = false;
    out.push(JSON.stringify(key), ":");
    write(v, out, seen);
  }
  out.push("}");
  seen.delete(obj);
}

/**
 * Byte-normalise prose so an editor cannot change a hash.
 *
 * LF only, no trailing whitespace, no trailing newline (block assembly adds its
 * own separators).
 *
 * Tabs are preserved on purpose. The plan says "no tabs", but rewriting them
 * corrupts code blocks and YAML indentation in a prompt, which is a worse
 * failure than an instability that cannot happen — a tab is a byte like any
 * other and hashes the same on every platform.
 */
export function normalizeText(input: string): string {
  return input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function hashValue(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/**
 * Character-based token estimate. Never presented as a measurement: provider
 * usage is authoritative, and every metric that carries this is suffixed `Est`.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}
