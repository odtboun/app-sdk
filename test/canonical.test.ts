import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJson, estimateTokens, hashValue, normalizeText, sha256Hex } from "../src/util/canonical.ts";
import { cacheHitRate, costMicroUsd, formatUsd, microToUsd, totalInputTokens } from "../src/util/money.ts";

test("canonicalJson sorts keys and drops whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: { z: [1, 2], y: true } }), '{"a":{"y":true,"z":[1,2]}}');
  assert.equal(canonicalJson([3, "x", null]), '[3,"x",null]');
});

test("canonicalJson ignores key insertion order but not values", () => {
  const one = canonicalJson({ a: 1, b: { c: 2, d: 3 } });
  const two = canonicalJson({ b: { d: 3, c: 2 }, a: 1 });
  assert.equal(one, two);
  assert.notEqual(one, canonicalJson({ a: 1, b: { c: 2, d: 4 } }));
});

test("canonicalJson escapes strings the way JSON does", () => {
  assert.equal(canonicalJson({ s: 'a"b\nc\u0000' }), '{"s":"a\\"b\\nc\\u0000"}');
  // A non-ASCII string is emitted literally; hashing it produces stable UTF-8.
  assert.equal(canonicalJson("é"), '"é"');
});

test("canonicalJson refuses unstable input instead of silently degrading", () => {
  assert.throws(() => canonicalJson({ n: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), /non-finite/);
  assert.throws(() => canonicalJson({ d: new Date(0) }), /Date/);
  assert.throws(() => canonicalJson({ m: new Map() }), /Map\/Set/);
  assert.throws(() => canonicalJson({ f: () => 1 }), /function/);
  const circular: Record<string, unknown> = {};
  circular["self"] = circular;
  assert.throws(() => canonicalJson(circular), /circular/);
});

test("canonicalJson drops undefined members, matching JSON.stringify", () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
});

test("normalizeText makes platform line endings and trailing space irrelevant", () => {
  assert.equal(normalizeText("a\r\nb\r\n"), "a\nb");
  assert.equal(normalizeText("a   \nb\t\n"), "a\nb");
  assert.equal(normalizeText("a\n\n\n"), "a");
  assert.equal(normalizeText("a\rb"), "a\nb");
  // Tabs at line start survive: rewriting them would corrupt code blocks.
  assert.equal(normalizeText("\tindented\t\n"), "\tindented");
});

test("normalizeText is idempotent", () => {
  const once = normalizeText(" x \r\n y \t\n\n");
  assert.equal(normalizeText(once), once);
});

test("hash stability: 1000 canonical serialisations produce one hash", () => {
  const build = () => ({ tools: [{ name: "b", schema: { type: "object" } }, { name: "a" }], policy: { x: 1 } });
  const hashes = new Set(Array.from({ length: 1000 }, () => hashValue(build())));
  assert.equal(hashes.size, 1);
});

test("hash changes on a single byte", () => {
  const a = hashValue({ prompt: "hello" });
  const b = hashValue({ prompt: "hellp" });
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("sha256Hex is UTF-8 based", () => {
  assert.equal(sha256Hex("é"), sha256Hex(new TextEncoder().encode("é")));
});

test("estimateTokens rounds up and treats empty as zero", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abc"), 1);
  assert.equal(estimateTokens("a".repeat(4001)), 1001);
});

test("cost arithmetic is exact integer micro-dollars", () => {
  const pricing = { inputPerMTok: 3, cachedInputPerMTok: 0.3, outputPerMTok: 15 };
  const usage = { tokensIn: 200, tokensOut: 250, cacheRead: 6000, cacheWrite: 0 };
  // 200*3 + 6000*0.3 + 250*15 = 600 + 1800 + 3750 = 6150 micro-USD
  assert.equal(costMicroUsd(usage, pricing), 6150);
  assert.equal(microToUsd(6150), 0.00615);
  assert.equal(formatUsd(6150), "$0.006150");
});

test("cache write is priced at input unless the provider says otherwise", () => {
  const usage = { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 1000 };
  assert.equal(costMicroUsd(usage, { inputPerMTok: 3, cachedInputPerMTok: 0.3, outputPerMTok: 15 }), 3000);
  assert.equal(
    costMicroUsd(usage, { inputPerMTok: 3, cachedInputPerMTok: 0.3, outputPerMTok: 15, cacheWritePerMTok: 3.75 }),
    3750,
  );
});

test("hit rate counts writes as input", () => {
  assert.equal(cacheHitRate({ tokensIn: 500, tokensOut: 0, cacheRead: 500, cacheWrite: 0 }), 0.5);
  assert.equal(cacheHitRate({ tokensIn: 0, tokensOut: 10, cacheRead: 0, cacheWrite: 0 }), 0);
  assert.equal(totalInputTokens({ tokensIn: 1, tokensOut: 0, cacheRead: 2, cacheWrite: 3 }), 6);
});
