import { HarnessError } from "../errors.ts";

/**
 * A JSON Schema subset, validated strictly.
 *
 * The contract with the app developer is: a schema we cannot fully enforce is a
 * configuration error at load time, never a keyword we quietly ignore. A schema
 * silently accepting `$ref` would mean the model's arguments are unchecked while
 * the app believes they are, which is the worst of both.
 *
 * Issues are collected rather than thrown one at a time, because they are fed
 * back to the model verbatim in the repair attempt — "limit: expected integer,
 * got string" is a fix; "validation failed" is a retry loop.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

/** Keywords that carry meaning but need no enforcement here. */
const ANNOTATIONS = new Set([
  "description",
  "title",
  "default",
  "examples",
  "$comment",
  "$schema",
  "$id",
  "format",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

const SUPPORTED = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  ...ANNOTATIONS,
]);

const MAX_ISSUES = 20;

/** Throws when the schema uses anything this validator cannot enforce. */
export function assertSupportedSchema(schema: unknown, path = "$"): void {
  if (schema === true || schema === false) return;
  if (schema === null || typeof schema !== "object") {
    throw new HarnessError("schema_unsupported", `${path}: a schema must be an object or a boolean`);
  }
  if (Array.isArray(schema)) {
    throw new HarnessError("schema_unsupported", `${path}: a schema must not be an array`);
  }
  const record = schema as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!SUPPORTED.has(key)) {
      throw new HarnessError(
        "schema_unsupported",
        `${path}: keyword '${key}' is not supported by this harness. Supported: ${[...SUPPORTED].sort().join(", ")}.`,
        { path, keyword: key },
      );
    }
  }
  if (record["type"] !== undefined) {
    const types = Array.isArray(record["type"]) ? record["type"] : [record["type"]];
    for (const t of types) {
      if (typeof t !== "string" || !TYPES.has(t)) {
        throw new HarnessError("schema_unsupported", `${path}: unknown type '${String(t)}'`);
      }
    }
  }
  const props = record["properties"];
  if (props !== undefined) {
    if (props === null || typeof props !== "object" || Array.isArray(props)) {
      throw new HarnessError("schema_unsupported", `${path}.properties must be an object`);
    }
    for (const [name, sub] of Object.entries(props as Record<string, unknown>)) {
      assertSupportedSchema(sub, `${path}.properties.${name}`);
    }
  }
  if (record["items"] !== undefined) assertSupportedSchema(record["items"], `${path}.items`);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = record[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) {
      throw new HarnessError("schema_unsupported", `${path}.${key} must be a non-empty array`);
    }
    list.forEach((sub, i) => assertSupportedSchema(sub, `${path}.${key}[${String(i)}]`));
  }
  if (record["not"] !== undefined) assertSupportedSchema(record["not"], `${path}.not`);
  const additional = record["additionalProperties"];
  if (additional !== undefined && typeof additional !== "boolean") {
    throw new HarnessError(
      "schema_unsupported",
      `${path}.additionalProperties must be true or false — a schema form is not supported`,
    );
  }
}

export function validateAgainstSchema(schema: unknown, value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walk(schema, value, "$", issues);
  return issues.slice(0, MAX_ISSUES);
}

export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message}`).join("; ");
}

function walk(schema: unknown, value: unknown, path: string, out: ValidationIssue[]): void {
  if (out.length >= MAX_ISSUES) return;
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    out.push({ path, message: "no value is allowed here" });
    return;
  }
  if (schema === null || typeof schema !== "object") return;
  const s = schema as Record<string, unknown>;

  if (s["const"] !== undefined && !deepEqual(s["const"], value)) {
    out.push({ path, message: `must equal ${JSON.stringify(s["const"])}` });
  }
  if (Array.isArray(s["enum"])) {
    const allowed = s["enum"];
    if (!allowed.some((candidate) => deepEqual(candidate, value))) {
      out.push({ path, message: `must be one of ${JSON.stringify(allowed)}` });
    }
  }

  if (s["type"] !== undefined) {
    const types = Array.isArray(s["type"]) ? (s["type"] as unknown[]) : [s["type"]];
    if (!types.some((t) => matchesType(t as string, value))) {
      out.push({
        path,
        message: `expected ${types.map(String).join(" or ")}, got ${describe(value)}`,
      });
      return;
    }
  }

  if (s["allOf"] !== undefined) {
    for (const sub of s["allOf"] as unknown[]) walk(sub, value, path, out);
  }
  if (s["anyOf"] !== undefined) {
    const subs = s["anyOf"] as unknown[];
    if (!subs.some((sub) => validateAgainstSchema(sub, value).length === 0)) {
      out.push({ path, message: "does not match any allowed shape" });
    }
  }
  if (s["oneOf"] !== undefined) {
    const subs = s["oneOf"] as unknown[];
    const matched = subs.filter((sub) => validateAgainstSchema(sub, value).length === 0).length;
    if (matched !== 1) out.push({ path, message: `must match exactly one shape (matched ${String(matched)})` });
  }
  if (s["not"] !== undefined && validateAgainstSchema(s["not"], value).length === 0) {
    out.push({ path, message: "must not match the excluded shape" });
  }

  if (typeof value === "number") {
    checkNumber(s, value, path, out);
  }
  if (typeof value === "string") {
    checkString(s, value, path, out);
  }
  if (Array.isArray(value)) {
    checkArray(s, value, path, out);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    checkObject(s, value as Record<string, unknown>, path, out);
  }
}

function checkNumber(s: Record<string, unknown>, value: number, path: string, out: ValidationIssue[]): void {
  const min = s["minimum"];
  if (typeof min === "number" && value < min) out.push({ path, message: `must be >= ${String(min)}` });
  const max = s["maximum"];
  if (typeof max === "number" && value > max) out.push({ path, message: `must be <= ${String(max)}` });
  const emin = s["exclusiveMinimum"];
  if (typeof emin === "number" && value <= emin) out.push({ path, message: `must be > ${String(emin)}` });
  const emax = s["exclusiveMaximum"];
  if (typeof emax === "number" && value >= emax) out.push({ path, message: `must be < ${String(emax)}` });
  const mult = s["multipleOf"];
  if (typeof mult === "number" && mult !== 0 && Math.abs(value / mult - Math.round(value / mult)) > 1e-9) {
    out.push({ path, message: `must be a multiple of ${String(mult)}` });
  }
}

function checkString(s: Record<string, unknown>, value: string, path: string, out: ValidationIssue[]): void {
  const min = s["minLength"];
  if (typeof min === "number" && value.length < min) {
    out.push({ path, message: `must be at least ${String(min)} characters (got ${String(value.length)})` });
  }
  const max = s["maxLength"];
  if (typeof max === "number" && value.length > max) {
    out.push({ path, message: `must be at most ${String(max)} characters (got ${String(value.length)})` });
  }
  const pattern = s["pattern"];
  if (typeof pattern === "string") {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      out.push({ path, message: `schema pattern is not a valid regular expression: ${pattern}` });
      return;
    }
    if (!re.test(value)) out.push({ path, message: `must match /${pattern}/` });
  }
}

function checkArray(s: Record<string, unknown>, value: unknown[], path: string, out: ValidationIssue[]): void {
  const min = s["minItems"];
  if (typeof min === "number" && value.length < min) {
    out.push({ path, message: `must have at least ${String(min)} items (got ${String(value.length)})` });
  }
  const max = s["maxItems"];
  if (typeof max === "number" && value.length > max) {
    out.push({ path, message: `must have at most ${String(max)} items (got ${String(value.length)})` });
  }
  if (s["uniqueItems"] === true) {
    const seen = new Set(value.map((v) => JSON.stringify(v)));
    if (seen.size !== value.length) out.push({ path, message: "items must be unique" });
  }
  if (s["items"] !== undefined) {
    value.forEach((item, i) => walk(s["items"], item, `${path}[${String(i)}]`, out));
  }
}

function checkObject(
  s: Record<string, unknown>,
  value: Record<string, unknown>,
  path: string,
  out: ValidationIssue[],
): void {
  const props = (s["properties"] ?? {}) as Record<string, unknown>;
  const required = s["required"];
  if (Array.isArray(required)) {
    for (const key of required) {
      if (typeof key !== "string") continue;
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        out.push({ path, message: `missing required property '${key}'` });
      }
    }
  }
  for (const [key, subSchema] of Object.entries(props)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    walk(subSchema, value[key], `${path}.${key}`, out);
  }
  if (s["additionalProperties"] === false) {
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        out.push({ path, message: `unexpected property '${key}'` });
      }
    }
  }
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
