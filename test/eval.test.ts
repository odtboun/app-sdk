import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadAppContext } from "../src/context/appcontext.ts";
import { bench } from "../src/eval/bench.ts";
import { aggregate, check, loadEvalCases, percentile, runEvals } from "../src/eval/runner.ts";
import { createHarness } from "../src/loop/harness.ts";
import { mockProvider, scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { Event, RunResult, Tool } from "../src/types.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/wander/leftspin", import.meta.url));

function fakeResult(overrides: Partial<RunResult> & { events?: Event[] } = {}): RunResult {
  return {
    runId: "r",
    status: "ok",
    output: "the answer is 42",
    metrics: {
      ttftMs: 10,
      steps: 1,
      tokensIn: 100,
      tokensOut: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      llmCostUsd: 0.0001,
      mediaCostUsd: 0,
      costUsd: 0.0001,
      appPrefixHash: "h",
      userBlockHash: null,
      prefixTokensEst: 50,
      shape: "converse",
    },
    events: [],
    steps: [],
    artifacts: [],
    ...overrides,
  };
}

test("text assertions read the output, not the journal", () => {
  assert.deepEqual(check({ text_contains: ["answer"] }, fakeResult()), []);
  assert.match(check({ text_contains: ["nope"] }, fakeResult())[0] ?? "", /missing "nope"/);
  assert.deepEqual(check({ text_matches: "^the answer" }, fakeResult()), []);
  assert.match(check({ text_matches: "^wrong" }, fakeResult())[0] ?? "", /does not match/);
});

test("json assertions are a deep subset match", () => {
  const result = fakeResult({ output: JSON.stringify({ a: 1, b: { c: [1, 2] } }) });
  assert.deepEqual(check({ json: { a: 1 } }, result), []);
  assert.deepEqual(check({ json: { b: { c: [1, 2] } } }, result), []);
  assert.match(check({ json: { a: 2 } }, result)[0] ?? "", /\$\.a: expected 2, got 1/);
  assert.match(check({ json: { nope: 1 } }, result)[0] ?? "", /\$\.nope/);
  assert.match(check({ json: { a: 1 } }, fakeResult({ output: "not json" }))[0] ?? "", /not valid JSON/);
});

test("tool expectations are about what ran", () => {
  const events: Event[] = [
    { t: "tool.call", id: "1", name: "search", args: {} },
    { t: "tool.result", id: "1", ok: false, error: "boom" },
  ];
  assert.deepEqual(check({ tool_called: "search" }, fakeResult({ events })), []);
  assert.match(check({ tool_called: "charge" }, fakeResult({ events }))[0] ?? "", /was not called/);
  assert.match(check({ no_tool_error: true }, fakeResult({ events }))[0] ?? "", /tool error: boom/);
});

test("status, reason and cost are assertions too", () => {
  assert.deepEqual(check({ status: "ok" }, fakeResult()), []);
  assert.match(check({ status: "error" }, fakeResult())[0] ?? "", /status ok, expected error/);
  assert.deepEqual(check({ max_cost_usd: 1 }, fakeResult()), []);
  assert.match(check({ max_cost_usd: 0.00001 }, fakeResult())[0] ?? "", /exceeds/);
});

test("percentiles are nearest-rank, without interpolation", () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile(values, 95), 95);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 95), 0);
});

test("aggregation buckets by tag, and untagged cases are never dropped", () => {
  const report = aggregate(
    [
      { index: 0, label: "a", ok: true, failures: [], tags: ["x"], status: "ok", latencyMs: 10, costUsd: 0.001, output: "" },
      { index: 1, label: "b", ok: false, failures: ["nope"], tags: ["x", "y"], status: "ok", latencyMs: 30, costUsd: 0.003, output: "" },
      { index: 2, label: "c", ok: true, failures: [], tags: [], status: "ok", latencyMs: 20, costUsd: 0.002, output: "" },
    ],
    "test.jsonl",
  );
  assert.equal(report.total, 3);
  assert.equal(report.passed, 2);
  assert.equal(report.byTag.find((t) => t.tag === "x")?.passRate, 0.5);
  assert.equal(report.byTag.find((t) => t.tag === "y")?.total, 1);
  assert.equal(report.byTag.find((t) => t.tag === "(untagged)")?.total, 1);
  assert.ok(Math.abs(report.costPerRunUsd - 0.002) < 1e-12);
});

test("a bad eval file fails with the line number", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-eval-"));
  try {
    const broken = join(dir, "broken.jsonl");
    await writeFile(broken, '{"input":"a"}\n{oops}\n');
    await assert.rejects(loadEvalCases(broken), /broken\.jsonl:2/);

    const empty = join(dir, "empty.jsonl");
    await writeFile(empty, "\n\n");
    await assert.rejects(loadEvalCases(empty), /no cases/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("running the fixture's own eval file reports per-tag stats", async () => {
  const cases = await loadEvalCases(join(FIXTURE, "evals", "smoke.jsonl"));
  assert.equal(cases.length, 2);

  const context = await loadAppContext(FIXTURE);
  // Handlers derived from the declarations, so the two cannot drift apart.
  const tools: Tool[] = context.toolDecls.map((decl) => ({
    name: decl.name,
    description: decl.description,
    schema: decl.schema,
    mode: decl.name === "cancel_booking" ? "reconcilable" : "idempotent",
    run: async () => ({ ok: true }),
    ...(decl.name === "cancel_booking" ? { reconcile: async () => undefined } : {}),
  }));

  const harness = await createHarness({
    context,
    provider: scriptedProvider([
      { text: "Flights to Lisbon from 89 EUR" },
      { toolCalls: [{ name: "cancel_booking", args: { booking_id: "BK-1" } }] },
      { text: "cancelled" },
    ]),
    store: memoryStore(),
    tools,
  });

  const report = await runEvals(harness, cases, { file: "smoke.jsonl" });
  assert.equal(report.total, 2);
  assert.equal(report.passed, 2, JSON.stringify(report.cases.map((c) => c.failures)));
  assert.deepEqual(report.byTag.map((t) => t.tag), ["destructive", "refund", "search"]);
  harness.close?.();
});

test("bench: the stable layout hits the cache, the naive one never does", async () => {
  const context = await loadAppContext(FIXTURE);
  const report = await bench({ context, provider: mockProvider(), model: "mock", iterations: 6 });

  const harnessRow = report.rows.find((r) => r.layout === "harness");
  const naiveRow = report.rows.find((r) => r.layout === "naive");
  assert.ok(harnessRow !== undefined && naiveRow !== undefined);

  assert.ok(harnessRow.hitRate > 0.5, `harness hit rate ${String(harnessRow.hitRate)}`);
  assert.equal(naiveRow.hitRate, 0, "a timestamp before the prompt makes every request cold");
  assert.ok(harnessRow.costUsdPerRequest < naiveRow.costUsdPerRequest);
  assert.ok(report.deltaPct < 0);
  assert.equal(report.simulated, true);
  assert.equal(report.cacheDiscountPct, 50);
});
