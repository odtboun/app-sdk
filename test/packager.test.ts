import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineAppContext, loadAppContext } from "../src/context/appcontext.ts";
import { HOT_TOOL_LIMIT, buildCachePlan } from "../src/context/packager.ts";
import type { AppContext, RunInput, ToolSchema } from "../src/types.ts";
const FIXTURE = fileURLToPath(new URL("./fixtures/wander/leftspin", import.meta.url));
const OPTS = { maxUserBlockChars: 4000 };

test("prefix is a function of the context alone: 100 plans, one hash", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const hashes = new Set<string>();
  for (let i = 0; i < 100; i += 1) {
    const input: RunInput = {
      input: `request ${String(i)}`,
      user: { id: `u-${String(i)}`, profile: { name: `user ${String(i)}` } },
    };
    hashes.add(buildCachePlan(ctx, input, OPTS).appPrefix.hash);
  }
  assert.equal(hashes.size, 1);
});

test("nothing volatile can enter the prefix", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(ctx, { input: "hi", user: { id: "u1" } }, OPTS);
  const prefix = plan.appPrefix.bytes;
  assert.doesNotMatch(prefix, /\r/);
  assert.doesNotMatch(prefix, /[ \t]+\n/);
  assert.doesNotMatch(prefix, /\d{4}-\d\d-\d\dT\d\d:/);
  assert.doesNotMatch(prefix, /u1/);
  // The user's own content lives in the tail, never in the prefix.
  assert.doesNotMatch(prefix, /^hi$/m);
});

test("sections appear in the fixed order, and empty ones are omitted", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const prefix = buildCachePlan(ctx, { input: "hi" }, OPTS).appPrefix.bytes;
  const order = ["# System", "# Policy"].map((s) => prefix.indexOf(s));
  assert.ok(order.every((i) => i >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.doesNotMatch(prefix, /# Examples/);
  assert.doesNotMatch(prefix, /# Tool catalogue/);
});

test("tool schemas ride in the native field, not duplicated into the system text", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(ctx, { input: "hi" }, OPTS);
  assert.deepEqual(
    plan.appPrefix.tools.map((t) => t.name),
    ["cancel_booking", "flight_detail", "search"],
  );
  // Paying for the schemas twice would be a real cost bug, and it would also
  // make the hash cover bytes that are not sent.
  assert.doesNotMatch(plan.appPrefix.bytes, /"input_schema"|"properties"/);
  assert.match(plan.appPrefix.bytes, /You are the travel assistant/);
});

test("the prefix hash covers the tool definitions", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const before = buildCachePlan(ctx, { input: "hi" }, OPTS).appPrefix.hash;
  const edited: AppContext = {
    ...ctx,
    toolDecls: ctx.toolDecls.map((d) =>
      d.name === "search" ? { ...d, schema: { ...d.schema, required: ["query", "limit"] } } : d,
    ),
  };
  const after = buildCachePlan(edited, { input: "hi" }, OPTS).appPrefix.hash;
  assert.notEqual(before, after);
});

test("the user block is a second, stable breakpoint and can be absent", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const none = buildCachePlan(ctx, { input: "hi" }, OPTS);
  assert.equal(none.userBlock, null);
  assert.equal(none.segments.length, 1);

  const withUser = buildCachePlan(ctx, { input: "hi", user: { id: "u1", profile: { plan: "pro" } } }, OPTS);
  assert.ok(withUser.userBlock !== null);
  assert.equal(withUser.segments.length, 2);
  assert.equal(withUser.segments[0]?.breakpoint, true);
  assert.equal(withUser.segments[1]?.breakpoint, true);
  assert.ok(withUser.userBlock.bytes.startsWith("# User\n"));

  const again = buildCachePlan(ctx, { input: "different request", user: { id: "u1", profile: { plan: "pro" } } }, OPTS);
  assert.equal(again.userBlock?.hash, withUser.userBlock.hash);
  assert.notEqual(again.tailHash, withUser.tailHash);
});

test("a user with neither profile nor memory produces no second breakpoint", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(ctx, { input: "hi", user: { id: "u1" } }, OPTS);
  assert.equal(plan.userBlock, null);
});

test("memory is bounded at a line boundary and marked when cut", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const memory = Array.from({ length: 200 }, (_, i) => `fact ${String(i)}`).join("\n");
  const plan = buildCachePlan(ctx, { input: "hi", user: { id: "u1", memory } }, { maxUserBlockChars: 100 });
  const bytes = plan.userBlock?.bytes ?? "";
  assert.ok(bytes.endsWith("[truncated]"));
  assert.ok(bytes.length <= 100 + "# Memory\n\n".length + "[truncated]".length);
  assert.doesNotMatch(bytes, /fact 199/);
});

test("short memory is not touched", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(ctx, { input: "hi", user: { id: "u1", memory: "likes window seats" } }, OPTS);
  assert.match(plan.userBlock?.bytes ?? "", /likes window seats/);
  assert.doesNotMatch(plan.userBlock?.bytes ?? "", /truncated/);
});

test("playbooks and artifacts go to the tail, playbook first", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(
    ctx,
    {
      input: "refund BK-1",
      playbooks: ["refund"],
      artifacts: [{ name: "receipt.txt", text: "Total 120 EUR" }],
    },
    OPTS,
  );
  const order = ["# Playbook: refund", "# Request", "# Artifact: receipt.txt"].map((s) => plan.tail.indexOf(s));
  assert.ok(order.every((i) => i >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // The playbook body is not in the prefix: that would make every app's cache cold.
  assert.doesNotMatch(plan.appPrefix.bytes, /airline/);
});

test("an unknown playbook fails with the list of real ones", async () => {
  const ctx = await loadAppContext(FIXTURE);
  assert.throws(() => buildCachePlan(ctx, { input: "x", playbooks: ["nope"] }, OPTS), /unknown playbook 'nope'.*refund/);
});

test("structured input is canonicalised so the tail hash is stable", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const a = buildCachePlan(ctx, { input: { b: 1, a: 2 } }, OPTS);
  const b = buildCachePlan(ctx, { input: { a: 2, b: 1 } }, OPTS);
  assert.equal(a.tailHash, b.tailHash);
  assert.match(a.tail, /# Request\n\n\{"a":2,"b":1\}/);
});

test("under the hot limit every tool is inline and load_tool does not exist", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const plan = buildCachePlan(ctx, { input: "hi" }, OPTS);
  assert.deepEqual(plan.inlineTools, ["cancel_booking", "flight_detail", "search"]);
  assert.deepEqual(plan.cataloguedTools, []);
  assert.doesNotMatch(plan.appPrefix.bytes, /load_tool/);
});

function manyTools(count: number, hotNames: string[]): ToolSchema[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `tool_${String(i).padStart(2, "0")}`,
    description: `does thing ${String(i)}`,
    schema: { type: "object", properties: { x: { type: "string" } } },
    ...(hotNames.includes(`tool_${String(i).padStart(2, "0")}`) ? { hot: true } : {}),
  }));
}

test("over the hot limit only marked tools are inline, the rest are catalogued", () => {
  const ctx: AppContext = defineAppContext({
    systemPrompt: "many tools",
    tools: manyTools(HOT_TOOL_LIMIT + 3, ["tool_00", "tool_01"]),
  });
  const plan = buildCachePlan(ctx, { input: "hi" }, OPTS);
  assert.deepEqual(plan.inlineTools, ["tool_00", "tool_01"]);
  assert.equal(plan.cataloguedTools.length, HOT_TOOL_LIMIT + 1);
  assert.match(plan.appPrefix.bytes, /# Tool catalogue/);
  assert.match(plan.appPrefix.bytes, /- tool_05: does thing 5 \(call load_tool/);
  // A catalogued schema is absent from the prefix, which is the point.
  assert.doesNotMatch(plan.appPrefix.bytes, /"name":"tool_05"/);
});

test("too many tools with no hot ones is a config error that says what to do", () => {
  const ctx = defineAppContext({ systemPrompt: "many", tools: manyTools(HOT_TOOL_LIMIT + 1, []) });
  assert.throws(() => buildCachePlan(ctx, { input: "hi" }, OPTS), /none is marked `hot: true`/);
});

test("marking more than the limit as hot is refused", () => {
  const names = Array.from({ length: HOT_TOOL_LIMIT + 1 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const ctx = defineAppContext({ systemPrompt: "many", tools: manyTools(HOT_TOOL_LIMIT + 1, names) });
  assert.throws(() => buildCachePlan(ctx, { input: "hi" }, OPTS), /at most 8 may be inline/);
});

test("hosted execution metadata never changes the prompt prefix", () => {
  const schema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
  const plain = defineAppContext({
    systemPrompt: "search app",
    tools: [{ name: "search", description: "Search things", schema }],
  });
  const hosted = defineAppContext({
    systemPrompt: "search app",
    tools: [
      {
        name: "search",
        description: "Search things",
        schema,
        executor: "http",
        endpoint: "https://api.example.com/search",
        secret: "search_signing_key",
        timeout_ms: 5000,
        max_result_bytes: 2048,
        approval: true,
        cost_micros: 3,
      },
    ],
  });
  const a = buildCachePlan(plain, { input: "hi" }, OPTS);
  const b = buildCachePlan(hosted, { input: "hi" }, OPTS);
  assert.equal(b.appPrefix.hash, a.appPrefix.hash);
  assert.equal(b.appPrefix.bytes, a.appPrefix.bytes);
  assert.deepEqual(b.appPrefix.tools, a.appPrefix.tools);
  assert.doesNotMatch(b.appPrefix.bytes, /api\.example\.com|search_signing_key|timeout/);
});

test("a prefix that would be unstable is refused before it is sent", async () => {
  const ctx = await loadAppContext(FIXTURE);
  const dirty: AppContext = { ...ctx, systemPrompt: `${ctx.systemPrompt}\r\nline with trailing space   ` };
  assert.throws(() => buildCachePlan(dirty, { input: "hi" }, OPTS), /trailing whitespace|contains CR/);
});
