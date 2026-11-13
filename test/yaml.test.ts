import assert from "node:assert/strict";
import test from "node:test";

import { parseScalar, parseYaml, splitFrontmatter } from "../src/context/yaml.ts";

test("parses a flat mapping with scalars", () => {
  assert.deepEqual(parseYaml("name: My app\nversion: 3\nlive: true\nnone: null\n"), {
    name: "My app",
    version: 3,
    live: true,
    none: null,
  });
});

test("parses nested maps and sequences of scalars", () => {
  const yaml = [
    "model:",
    "  default: gpt-4o-mini",
    "  scout: gpt-4o-mini",
    "allow:",
    "  - a",
    "  - b",
  ].join("\n");
  assert.deepEqual(parseYaml(yaml), {
    model: { default: "gpt-4o-mini", scout: "gpt-4o-mini" },
    allow: ["a", "b"],
  });
});

test("parses sequences of maps", () => {
  const yaml = [
    "tools:",
    "  - name: search",
    "    mode: idempotent",
    "  - name: charge",
    "    mode: unreconcilable",
  ].join("\n");
  assert.deepEqual(parseYaml(yaml), {
    tools: [
      { name: "search", mode: "idempotent" },
      { name: "charge", mode: "unreconcilable" },
    ],
  });
});

test("inline arrays, quoting and comments", () => {
  const yaml = [
    'tags: [extract, "media", 3]  # trailing comment',
    "url: http://example.com/#frag",
    'quoted: "a: b"',
    "single: 'it''s'",
    "# standalone comment",
  ].join("\n");
  assert.deepEqual(parseYaml(yaml), {
    tags: ["extract", "media", 3],
    url: "http://example.com/#frag",
    quoted: "a: b",
    single: "it's",
  });
});

test("block scalars keep line structure", () => {
  const yaml = ["prompt: |", "  line one", "  line two", "", "  after blank", "next: 1"].join("\n");
  assert.deepEqual(parseYaml(yaml), {
    prompt: "line one\nline two\n\nafter blank",
    next: 1,
  });
});

test("folded scalars join lines", () => {
  const yaml = ["policy: >", "  a b", "  c d", "next: 1"].join("\n");
  assert.deepEqual(parseYaml(yaml), { policy: "a b c d", next: 1 });
});

test("blank values become null, and a nested block is not confused with one", () => {
  assert.deepEqual(parseYaml("a:\nb: 1\n"), { a: null, b: 1 });
});

test("flow maps and arrays nest the way JSON Schemas are usually written", () => {
  const yaml = [
    "schema:",
    "  type: object",
    "  properties:",
    "    query: {type: string, description: 'what to search for'}",
    "    limit: {type: integer, minimum: 1}",
    "  required: [query]",
  ].join("\n");
  assert.deepEqual(parseYaml(yaml), {
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "what to search for" },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["query"],
    },
  });
});

test("nested flow collections split at the right comma", () => {
  assert.deepEqual(parseScalar("[{a: 1, b: 2}, [x, y]]"), [{ a: 1, b: 2 }, ["x", "y"]]);
});

test("fails loudly with a line number instead of guessing", () => {
  assert.throws(() => parseYaml("a: 1\na: 2\n"), /duplicate key 'a'/);
  assert.throws(() => parseYaml("\ta: 1\n"), /tab in indentation/);
  assert.throws(() => parseYaml("- a\n- b\n"), /document root must be a mapping/);
  assert.throws(() => parseYaml("a: {b: 1, b: 2}\n"), /duplicate key 'b'/);
  assert.throws(() => parseYaml("a: [1, 2\n"), /unterminated inline mapping|unterminated inline array/);
  assert.throws(() => parseYaml("a: &anchor 1\n"), /anchors and aliases/);
  assert.throws(() => parseYaml("list:\n  - |\n    x\n"), /block scalar as a sequence item/);
  assert.throws(() => parseYaml("a: 1\n  b: 2\n"), /unexpected content/);
});

test("scalar parsing covers the types the context files use", () => {
  assert.equal(parseScalar("3"), 3);
  assert.equal(parseScalar("-2.5"), -2.5);
  assert.equal(parseScalar("true"), true);
  assert.equal(parseScalar("~"), null);
  assert.equal(parseScalar(""), null);
  assert.equal(parseScalar("v1.2.3"), "v1.2.3");
  assert.deepEqual(parseScalar("[a, 'b c']"), ["a", "b c"]);
});

test("splitFrontmatter separates config from the prompt body", () => {
  const md = ["---", "name: demo", "model:", "  default: m", "---", "# Body", "", "Hello."].join("\n");
  const { data, body } = splitFrontmatter(md);
  assert.deepEqual(data, { name: "demo", model: { default: "m" } });
  assert.equal(body, "# Body\n\nHello.");
});

test("a file without frontmatter is all body", () => {
  const { data, body } = splitFrontmatter("just text");
  assert.deepEqual(data, {});
  assert.equal(body, "just text");
});

test("frontmatter is stable across CRLF sources", () => {
  const lf = splitFrontmatter("---\nname: x\n---\nbody\n");
  const crlf = splitFrontmatter("---\r\nname: x\r\n---\r\nbody\r\n");
  assert.deepEqual(crlf.data, lf.data);
  assert.equal(crlf.body.replace(/\r\n?/g, "\n"), lf.body);
});
