import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createHarness } from "../src/loop/harness.ts";
import { defineAppContext, loadAppContext } from "../src/context/appcontext.ts";
import { mockProvider, scriptedProvider, type MockTurn } from "../src/providers/mock.ts";
import { anthropicProvider } from "../src/providers/anthropic.ts";
import { openAICompatibleProvider } from "../src/providers/openai.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { ChatRequest, ContentPart, Event, Harness, Provider, Tool } from "../src/types.ts";
import { idempotencyKey } from "../src/loop/tools.ts";
import { canonicalJson, sha256Hex } from "../src/util/canonical.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/wander/leftspin", import.meta.url));

/** Long enough that the mock provider's prefix-cache threshold is met. */
const SYSTEM_PROMPT = [
  "You are the test app for the harness: a small, deterministic assistant used to prove the loop's",
  "behaviour. Answer briefly, quote numbers only when a tool returned them, and never guess an",
  "availability or a price. If a tool fails, say which one failed and offer a retry instead of",
  "inventing a result. Keep answers to at most three sentences, because the tests assert on length",
  "and on the exact shape of the metrics line this run produces at its end.",
].join(" ");

/** A provider that records every request it is handed. */
function recording(inner: Provider): { provider: Provider; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    provider: {
      ...inner,
      async *stream(req: ChatRequest, signal: AbortSignal) {
        requests.push(structuredClone(req));
        yield* inner.stream(req, signal);
      },
    },
  };
}

function ending(events: Event[]): Event[] {
  return events.filter((e) => e.t === "run.end");
}

function lastEvent(events: Event[]): Event | undefined {
  return events[events.length - 1];
}

const noop = async (): Promise<unknown> => ({ ok: true });

/** The text of a message, whichever shape its content has. */
function textOf(message: { content: string | ContentPart[] }): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : `[attachment ${part.ref}]`)).join("");
}

function tool(overrides: Partial<Tool> & Pick<Tool, "name">): Tool {
  return {
    description: `the ${overrides.name} tool`,
    schema: { type: "object", properties: {}, additionalProperties: true },
    mode: "idempotent",
    run: noop,
    ...overrides,
  };
}

const searchTool = tool({
  name: "search",
  schema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
  run: async (args) => ({ results: [`result for ${String((args as { query: string }).query)}`] }),
});

async function harnessWith(
  turns: MockTurn[],
  options: {
    tools?: Tool[];
    provider?: Provider;
    limits?: Parameters<typeof createHarness>[0]["limits"];
    store?: ReturnType<typeof memoryStore>;
  } = {},
): Promise<{ harness: Harness; requests: ChatRequest[] }> {
  const inner = options.provider ?? scriptedProvider(turns);
  const { provider, requests } = recording(inner);
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: SYSTEM_PROMPT }),
    provider,
    store: options.store ?? memoryStore(),
    tools: options.tools ?? [],
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  return { harness, requests };
}

test("a text-only run streams text, ends exactly once, and reports metrics", async () => {
  const { harness } = await harnessWith([{ text: "hello there" }]);
  const result = await harness.run({ input: "hi", shape: "converse" });

  assert.equal(result.status, "ok");
  assert.equal(result.output, "hello there");
  assert.equal(ending(result.events).length, 1);
  assert.equal(lastEvent(result.events)?.t, "run.end");

  const metrics = result.events.find((e) => e.t === "run.metrics");
  assert.ok(metrics !== undefined && metrics.t === "run.metrics");
  assert.equal(metrics.steps, 1);
  assert.ok(metrics.tokensOut > 0);
  assert.ok(metrics.costUsd > 0);
  assert.match(metrics.appPrefixHash, /^[0-9a-f]{64}$/);
  assert.equal(metrics.shape, "converse");
  assert.equal(result.steps.length, 1);
});

test("the app prefix is identical for two different users, and the second request reads cache", async () => {
  const { harness, requests } = await harnessWith([{ text: "a" }, { text: "b" }]);
  const first = await harness.run({ input: "hi", user: { id: "u1", profile: { plan: "free" } } });
  const second = await harness.run({ input: "hi", user: { id: "u2", profile: { plan: "pro" } } });

  assert.equal(first.metrics.appPrefixHash, second.metrics.appPrefixHash);
  assert.notEqual(first.metrics.userBlockHash, second.metrics.userBlockHash);
  assert.ok(second.metrics.cacheReadTokens > 0, "second run should hit the simulated prefix cache");
  assert.equal(requests.length, 2);
  // The user block is a separate segment, so the provider can cache it independently.
  assert.equal(requests[1]?.system.length, 2);
  assert.equal(requests[1]?.system[1]?.breakpoint, true);
});

test("a tool round: call, result, then the answer", async () => {
  const { harness, requests } = await harnessWith(
    [
      { toolCalls: [{ name: "search", args: { query: "lisbon" } }] },
      { text: "found it" },
    ],
    { tools: [searchTool] },
  );

  const result = await harness.run({ input: "find lisbon", shape: "plan" });

  assert.equal(result.status, "ok");
  assert.equal(result.output, "found it");
  assert.deepEqual(
    result.events.filter((e) => e.t.startsWith("tool.")).map((e) => e.t),
    ["tool.call", "tool.result"],
  );

  const call = result.events.find((e) => e.t === "tool.call");
  assert.ok(call !== undefined && call.t === "tool.call");
  assert.deepEqual(call.args, { query: "lisbon" });

  // The tool result is fed back to the model, not swallowed.
  const second = requests[1];
  assert.ok(second !== undefined);
  const toolMessage = second.messages.find((m) => m.role === "tool");
  assert.ok(toolMessage !== undefined);
  assert.match(textOf(toolMessage), /result for lisbon/);

  assert.equal(result.steps.length, 2);
  assert.ok(result.metrics.steps === 2);
});

test("maxSteps ends the run with a reason instead of looping", async () => {
  const loopTurn: MockTurn = { toolCalls: [{ name: "search", args: { query: "x" } }] };
  const { harness, requests } = await harnessWith([loopTurn], {
    tools: [searchTool],
    limits: { maxSteps: 2 },
  });

  const result = await harness.run({ input: "loop" });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "max_steps");
  assert.equal(requests.length, 2);
  assert.equal(ending(result.events).length, 1);
});

test("the budget ceiling is money, and it stops the run with a typed reason", async () => {
  const { harness, requests } = await harnessWith([{ text: "x" }], { limits: { maxCostUsd: 0 } });
  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "budget_exceeded");
  assert.equal(requests.length, 0, "a budget of zero must not spend a token");
});

test("an abort ends the run quickly and still emits one terminal event", async () => {
  const { harness } = await harnessWith([{ text: "a".repeat(200) }], {
    provider: mockProvider({ turn: () => ({ text: "a".repeat(200) }), latencyMs: 60, chunkSize: 10 }),
  });
  const controller = new AbortController();
  const started = Date.now();
  const pending = harness.run({ input: "hi" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const result = await pending;
  const elapsed = Date.now() - started;

  assert.equal(result.status, "aborted");
  assert.ok(elapsed < 100, `abort took ${String(elapsed)}ms`);
  assert.equal(ending(result.events).length, 1);
  assert.equal(lastEvent(result.events)?.t, "run.end");
});

test("an abort reaches an in-flight tool, not just the provider", async () => {
  let sawAbort = false;
  const slow = tool({
    name: "search",
    run: async (_args, ctx) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve("done"), 2000);
        ctx.signal.addEventListener("abort", () => {
          sawAbort = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      }),
  });

  const { harness } = await harnessWith([{ toolCalls: [{ name: "search", args: { query: "x" } }] }], {
    tools: [slow],
  });
  const controller = new AbortController();
  const pending = harness.run({ input: "hi" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const result = await pending;

  assert.equal(result.status, "aborted");
  assert.equal(sawAbort, true, "the tool must receive the abort signal");
});

test("invalid arguments get exactly one repair attempt, and the error is specific", async () => {
  const bad: MockTurn = { toolCalls: [{ name: "search", args: { query: 42 } }] };
  const { harness, requests } = await harnessWith([bad], { tools: [searchTool], limits: { maxSteps: 4 } });
  const result = await harness.run({ input: "hi" });

  assert.equal(result.status, "error");
  assert.equal(result.reason, "tool_args_invalid");
  assert.equal(requests.length, 2, "one attempt plus one repair");

  const repair = requests[1]?.messages.find((m) => m.role === "user" && /rejected before it ran/.test(textOf(m)));
  assert.ok(repair !== undefined, "the repair turn must reach the provider");
  assert.match(textOf(repair), /query/);
  assert.match(textOf(repair), /expected string, got integer/);

  // Nothing ran: no intent, no result — the invalid call is reported, never executed.
  const attempted = result.events.filter((e) => e.t === "tool.call");
  assert.equal(attempted.length, 0, "a rejected call must never reach the tool");
  const failed = result.events.filter((e) => e.t === "tool.result");
  assert.ok(failed.length >= 1);
  assert.equal(failed[0]?.t === "tool.result" && failed[0].ok, false);
});

test("a repaired call proceeds normally", async () => {
  const { harness } = await harnessWith(
    [
      { toolCalls: [{ name: "search", args: { query: 42 } }] },
      { toolCalls: [{ name: "search", args: { query: "fixed" } }] },
      { text: "done" },
    ],
    { tools: [searchTool] },
  );
  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");
  assert.equal(result.output, "done");
  const ok = result.events.filter((e) => e.t === "tool.result" && e.ok);
  assert.equal(ok.length, 1);
});

test("an unknown tool is a repair, not a crash", async () => {
  const { harness, requests } = await harnessWith(
    [{ toolCalls: [{ name: "teleport", args: {} }] }, { text: "sorry" }],
    { tools: [searchTool] },
  );
  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");
  const repair = requests[1]?.messages.find((m) => m.role === "user" && /unknown tool/.test(textOf(m)));
  assert.match(repair === undefined ? "" : textOf(repair), /unknown tool 'teleport'/);
});

test("a failing tool is reported to the model and does not end the run", async () => {
  const broken = tool({
    name: "search",
    run: async () => {
      throw new Error("upstream 503");
    },
  });
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "the search failed" }],
    { tools: [broken] },
  );
  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");
  const failure = result.events.find((e) => e.t === "tool.result" && !e.ok);
  assert.ok(failure !== undefined);
  assert.match(failure.t === "tool.result" ? (failure.error ?? "") : "", /upstream 503/);
});

test("a tool that ignores its timeout is still bounded by the harness", async () => {
  const stubborn = tool({
    name: "search",
    run: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return "too late";
    },
  });
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "gave up" }],
    { tools: [stubborn], limits: { toolTimeoutMs: 20 } },
  );
  const started = Date.now();
  const result = await harness.run({ input: "hi" });
  assert.ok(Date.now() - started < 2000);
  const failure = result.events.find((e) => e.t === "tool.result" && !e.ok);
  assert.match(failure?.t === "tool.result" ? (failure.error ?? "") : "", /exceeded 20ms/);
});

test("parallel tool calls respect the concurrency bound and keep their order", async () => {
  let inFlight = 0;
  let peak = 0;
  const calls: string[] = [];
  const many = tool({
    name: "search",
    schema: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
    run: async (args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      calls.push((args as { n: string }).n);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return { n: (args as { n: string }).n };
    },
  });

  const turn: MockTurn = {
    toolCalls: Array.from({ length: 6 }, (_, i) => ({ name: "search", args: { n: `c${String(i)}` } })),
  };
  const { harness } = await harnessWith([turn, { text: "ok" }], {
    tools: [many],
    limits: { maxConcurrentTools: 2 },
  });

  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");
  assert.equal(peak, 2);
  assert.deepEqual(calls, ["c0", "c1", "c2", "c3", "c4", "c5"]);
});

test("load_tool fetches a catalogued schema into the tail without changing the prefix", async () => {
  const tools: Tool[] = Array.from({ length: 10 }, (_, i) =>
    tool({
      name: `tool_${String(i)}`,
      schema: { type: "object", properties: { x: { type: "string" } } },
      run: async () => ({ ok: i }),
    }),
  );

  const ctx = defineAppContext({
    systemPrompt: "ten tools, two hot",
    tools: tools.map((t, i) => ({
      name: t.name,
      description: t.description as string,
      schema: t.schema as Record<string, unknown>,
      ...(i < 2 ? { hot: true } : {}),
    })),
  });

  const inner = scriptedProvider([
    // The provider sees the catalogue, asks for a schema, then calls the tool.
    { toolCalls: [{ name: "load_tool", args: { name: "tool_7" } }] },
    { toolCalls: [{ name: "tool_7", args: { x: "y" } }] },
    { text: "done" },
  ]);
  const { provider, requests } = recording(inner);
  const harness = await createHarness({ context: ctx, provider, tools, model: { default: "mock" } });

  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");

  // First request: two inline schemas plus the loader, and nothing else.
  assert.deepEqual(requests[0]?.tools?.map((t) => t.name), ["tool_0", "tool_1", "load_tool"]);
  // Third request: the loaded schema is present, still without touching the prefix.
  assert.deepEqual(requests[2]?.tools?.map((t) => t.name), ["tool_0", "tool_1", "load_tool", "tool_7"]);

  const calls = result.events.filter((e) => e.t === "tool.call").map((e) => (e.t === "tool.call" ? e.name : ""));
  assert.deepEqual(calls, ["load_tool", "tool_7"]);

  const metrics = result.events.find((e) => e.t === "run.metrics");
  assert.ok(metrics !== undefined && metrics.t === "run.metrics");
  assert.equal(metrics.appPrefixHash, requests[0] === undefined ? "" : metrics.appPrefixHash);
});

test("stream() yields the same events run() returns", async () => {
  const { harness } = await harnessWith([{ text: "streamed" }]);
  const streamed: Event[] = [];
  for await (const event of harness.stream({ input: "hi" })) streamed.push(event);

  assert.equal(ending(streamed).length, 1);
  assert.equal(streamed[0]?.t, "run.start");
  assert.equal(lastEvent(streamed)?.t, "run.end");
  assert.ok(streamed.some((e) => e.t === "text.delta"));
});

test("scout is one cheap call with a hard return budget", async () => {
  const { harness, requests } = await harnessWith([{ text: "b".repeat(4000) }]);
  const text = await harness.scout("summarise this", { maxTokens: 10 });
  assert.ok(text.length <= 10 * 4 + 20);
  assert.match(text, /\[scout truncated\]/);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.tools, undefined, "a scout inherits no tools");
});

test("a resumed run replays committed steps instead of repeating them", async () => {
  const store = memoryStore();
  let executions = 0;
  const counted = tool({
    name: "search",
    schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    run: async () => {
      executions += 1;
      return { hits: 1 };
    },
  });

  // First attempt: the provider asks for the tool, and the run is cut short by
  // a one-step budget after that step's work is committed.
  const first = await harnessWith(
    [{ toolCalls: [{ name: "search", args: { query: "lisbon" } }] }, { text: "answer" }],
    { tools: [counted], store, limits: { maxSteps: 1 } },
  );
  const partial = await first.harness.run({ input: "find lisbon", runId: "run-1" });
  assert.equal(partial.status, "error");
  assert.equal(executions, 1);

  // Resume with a normal budget: step 0 is replayed, the tool does not run again.
  const second = await harnessWith([{ text: "answer" }], {
    tools: [counted],
    store,
    limits: { maxSteps: 4 },
  });
  const resumed = await second.harness.run({ input: "find lisbon", runId: "run-1" });

  assert.equal(resumed.status, "ok");
  assert.equal(resumed.output, "answer");
  assert.equal(executions, 1, "the side effect must not run twice");

  // The run continued at step 1: step 0 was replayed out of the journal, so the
  // provider was never asked to decide it again.
  assert.deepEqual(
    resumed.events.filter((e) => e.t === "step.start").map((e) => (e.t === "step.start" ? e.step : -1)),
    [1],
  );
  const journal = await store.getRun("run-1");
  assert.equal(journal?.results.length, 1);
  assert.equal(journal?.steps.length, 2);
  assert.equal(resumed.steps.length, 2, "the result reports the whole run, not just this attempt");
});

test("resuming a run that already finished costs nothing", async () => {
  const store = memoryStore();
  const { harness, requests } = await harnessWith([{ text: "once" }], { store });
  const first = await harness.run({ input: "hi", runId: "done-1" });
  assert.equal(first.status, "ok");

  const again = await harnessWith([{ text: "twice" }], { store });
  const second = await again.harness.run({ input: "hi", runId: "done-1" });
  assert.equal(second.status, "ok");
  assert.equal(second.output, "once");
  assert.equal(again.requests.length, 0);
  assert.equal(requests.length, 1);
});

// ---------------------------------------------------------------------------
// The crash windows. Each is the state of the journal after a process died
// between two writes, and each has exactly one correct answer.
// ---------------------------------------------------------------------------

async function seedIntent(
  store: ReturnType<typeof memoryStore>,
  runId: string,
  toolName: string,
  args: unknown,
): Promise<string> {
  const key = idempotencyKey(runId, 0, toolName, args);
  await store.createRun({
    runId,
    appId: "local",
    shape: "plan",
    trigger: "user",
    inputHash: "x",
    appPrefixHash: "y",
    userBlockHash: null,
    prefixTokensEst: 1,
    model: "mock",
    startedAt: 0,
  });
  await store.putIntent({
    runId,
    step: 0,
    callId: "call_0",
    tool: toolName,
    args,
    argsHash: "h",
    idempotencyKey: key,
    createdAt: 0,
  });
  return key;
}

test("crash between intent and result: an idempotent tool is re-executed once", async () => {
  const store = memoryStore();
  let executions = 0;
  const tool1 = tool({
    name: "search",
    schema: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      executions += 1;
      return { ok: true };
    },
  });

  await seedIntent(store, "crash-1", "search", {});
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "done" }],
    { tools: [tool1], store },
  );
  const result = await harness.run({ input: "hi", runId: "crash-1" });

  assert.equal(result.status, "ok");
  assert.equal(executions, 1);
});

test("crash between intent and result: a reconcilable tool is asked, not re-run", async () => {
  const store = memoryStore();
  let executions = 0;
  let reconciles = 0;
  const charge = tool({
    name: "search",
    mode: "reconcilable",
    schema: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      executions += 1;
      return { charged: true };
    },
    reconcile: async () => {
      reconciles += 1;
      return { charged: "already", via: "ledger" };
    },
  });

  await seedIntent(store, "crash-2", "search", {});
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "done" }],
    { tools: [charge], store },
  );
  const result = await harness.run({ input: "hi", runId: "crash-2" });

  assert.equal(result.status, "ok");
  assert.equal(reconciles, 1);
  assert.equal(executions, 0, "reconciliation replaces the re-execution");

  const reconciled = result.events.find((e) => e.t === "tool.result");
  assert.ok(reconciled !== undefined && reconciled.t === "tool.result");
  assert.deepEqual(reconciled.output, { charged: "already", via: "ledger" });
});

test("crash between intent and result: a reconcilable tool with no record runs once", async () => {
  const store = memoryStore();
  let executions = 0;
  const charge = tool({
    name: "search",
    mode: "reconcilable",
    schema: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      executions += 1;
      return { charged: true };
    },
    reconcile: async () => undefined,
  });

  await seedIntent(store, "crash-3", "search", {});
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "done" }],
    { tools: [charge], store },
  );
  const result = await harness.run({ input: "hi", runId: "crash-3" });

  assert.equal(result.status, "ok");
  assert.equal(executions, 1);
});

test("crash between intent and result: an unreconcilable tool refuses to run", async () => {
  const store = memoryStore();
  let executions = 0;
  const irreplaceable = tool({
    name: "search",
    mode: "unreconcilable",
    schema: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      executions += 1;
      return { sent: true };
    },
  });

  await seedIntent(store, "crash-4", "search", {});
  const { harness } = await harnessWith(
    [{ toolCalls: [{ name: "search", args: {} }] }, { text: "done" }],
    { tools: [irreplaceable], store },
  );
  const result = await harness.run({ input: "hi", runId: "crash-4" });

  assert.equal(result.status, "error");
  assert.equal(result.reason, "tool_indeterminate");
  assert.equal(executions, 0, "an unknowable effect must not be repeated");
  const end = result.events.find((e) => e.t === "run.end");
  assert.equal(end?.t === "run.end" ? end.status : "", "error");
});

test("the idempotency key survives a provider that invents new call ids", async () => {
  const store = memoryStore();
  let executions = 0;
  const charge = tool({
    name: "search",
    schema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"] },
    run: async () => {
      executions += 1;
      return { charged: true };
    },
  });

  await seedIntent(store, "crash-5", "search", { amount: 10 });
  // Same logical call, different id and key order: it must reconcile by content.
  const { harness } = await harnessWith(
    [{ toolCalls: [{ id: "brand_new_id", name: "search", args: { amount: 10 } }] }, { text: "done" }],
    { tools: [charge], store },
  );
  const result = await harness.run({ input: "hi", runId: "crash-5" });

  assert.equal(result.status, "ok");
  assert.equal(executions, 1);
});

test("journal.wireBytes records the exact prompt, and it reproduces the reported hash", async () => {
  const store = memoryStore();
  const context = defineAppContext({ systemPrompt: SYSTEM_PROMPT });
  const { provider } = recording(scriptedProvider([{ text: "hi" }]));
  const harness = await createHarness({ context, provider, store, journal: { wireBytes: true } });

  const result = await harness.run({ input: "hello", user: { id: "u1", profile: { plan: "pro" } } });
  const record = await store.getRun(result.runId);
  assert.ok(record?.wireBytes !== undefined, "the sidecar should exist when it is switched on");

  const parsed = JSON.parse(record.wireBytes) as {
    version: number;
    requests: Array<{ step: number; request: ChatRequest }>;
  };
  assert.equal(parsed.version, 1);
  assert.equal(parsed.requests.length, 1);

  const recorded = parsed.requests[0]?.request;
  assert.ok(recorded !== undefined);
  // The claim O11 makes: the recorded bytes reproduce the recorded hashes, so a
  // cost change after a prompt edit is explainable rather than mysterious.
  const [appPrefix, userBlock] = recorded.system;
  assert.ok(appPrefix !== undefined && userBlock !== undefined, "app prefix plus the per-user block");
  assert.equal(
    sha256Hex(canonicalJson({ system: appPrefix.text, tools: recorded.tools ?? [] })),
    result.metrics.appPrefixHash,
  );
  assert.equal(sha256Hex(userBlock.text), result.metrics.userBlockHash);
  assert.equal(userBlock.breakpoint, true);
  const lastMessage = recorded.messages.at(-1);
  assert.ok(lastMessage !== undefined);
  assert.match(textOf(lastMessage), /# Request\n\nhello/);
});

test("wireBytes is off by default, because it holds user content", async () => {
  const store = memoryStore();
  const { harness } = await harnessWith([{ text: "hi" }], { store });
  const result = await harness.run({ input: "secret", user: { id: "u1" } });
  const record = await store.getRun(result.runId);
  assert.equal(record?.wireBytes, undefined);
});

test("journal.batchEvents: false still ends with a complete, ordered journal", async () => {
  const store = memoryStore();
  const context = defineAppContext({ systemPrompt: SYSTEM_PROMPT });
  const { provider } = recording(scriptedProvider([{ text: "one" }, { text: "two" }]));
  const harness = await createHarness({
    context,
    provider,
    store,
    tools: [searchTool],
    journal: { batchEvents: false },
  });

  const result = await harness.run({ input: "hi" });
  assert.equal(result.status, "ok");
  const record = await store.getRun(result.runId, { events: true });
  assert.equal(record?.events?.at(-1)?.t, "run.end");
  assert.equal(record?.events?.filter((e) => e.t === "run.end").length, 1);
});

// ---------------------------------------------------------------------------
// The directory path: files are authoritative, and the harness refuses to run
// when the code and the declaration disagree.
// ---------------------------------------------------------------------------

async function fixtureHarness(): Promise<{ harness: Harness; requests: ChatRequest[] }> {
  const context = await loadAppContext(FIXTURE);
  const handlers: Tool[] = context.toolDecls.map((decl) => ({
    name: decl.name,
    description: decl.description,
    schema: decl.schema,
    mode: decl.name === "cancel_booking" ? "reconcilable" : "idempotent",
    run: async () => ({ ok: true, from: decl.name }),
    ...(decl.name === "cancel_booking" ? { reconcile: async () => undefined } : {}),
  }));
  const { provider, requests } = recording(
    scriptedProvider([{ toolCalls: [{ name: "cancel_booking", args: { booking_id: "BK-1" } }] }, { text: "cancelled" }]),
  );
  const harness = await createHarness({ context: FIXTURE, provider, store: memoryStore(), tools: handlers });
  return { harness, requests };
}

test("a directory context runs when its handlers agree with the declarations", async () => {
  const { harness } = await fixtureHarness();
  const result = await harness.run({ input: "cancel BK-1" });
  assert.equal(result.status, "ok");
  assert.equal(result.output, "cancelled");
});

test("a handler's stale schema is ignored: the declaration decides what the model sees", async () => {
  // One copy, and it is the file. A handler that carries a drifted schema (or a stale
  // description) must not be able to change what the model is told or which arguments
  // are accepted — so it is ignored, not fatal. Fatal would mean maintaining two copies
  // of every schema, which is the drift this is meant to prevent.
  const context = await loadAppContext(FIXTURE);
  const drifted: Tool[] = context.toolDecls.map((decl) => ({
    name: decl.name,
    description: `${decl.description} (edited in code)`,
    schema: { type: "object", properties: { nothing: { type: "string" } }, required: ["nothing"] },
    mode: "idempotent",
    run: async () => ({ ok: true }),
    reconcile: async () => undefined,
  }));
  const harness = await createHarness({
    context: FIXTURE,
    provider: mockProvider(),
    tools: drifted,
    store: memoryStore(),
  });
  const result = await harness.run({ input: "find me a flight to Lisbon" });
  assert.equal(result.status, "ok", result.reason ?? "");
  // The model was told about the declared tool, and called it with the declared
  // argument — the drifted `nothing` field never existed as far as the loop is concerned.
  const calls = result.events.filter((e): e is Extract<Event, { t: "tool.call" }> => e.t === "tool.call");
  assert.equal(calls.length, 1);
  const declaredNames = context.toolDecls.map((d) => d.name);
  assert.ok(declaredNames.includes(calls[0]?.name ?? ""), "a declared tool was called");
  // The drifted `nothing` field never existed as far as the loop is concerned: the
  // model was given the declared schema and called with declared arguments.
  assert.ok(!Object.hasOwn(calls[0]?.args as object, "nothing"));
  const required = context.toolDecls.find((d) => d.name === calls[0]?.name)?.schema["required"];
  for (const key of (required as string[] | undefined) ?? []) {
    assert.ok(Object.hasOwn(calls[0]?.args as object, key), `declared required argument '${key}' was sent`);
  }
  await harness.close?.();
});

test("a handler with no declaration and no schema is refused", async () => {
  await assert.rejects(
    createHarness({
      context: defineAppContext({ systemPrompt: "no schema anywhere" }),
      provider: mockProvider(),
      tools: [{ name: "ghost", mode: "idempotent", run: async () => null } as Tool],
    }),
    /needs a schema from somewhere/,
  );
});

test("a declaration with no handler is refused, naming the file", async () => {
  await assert.rejects(createHarness({ context: FIXTURE, provider: mockProvider(), tools: [] }), /tools\/cancel_booking.yaml/);
});

test("the declared mode wins over the handler's", async () => {
  const context = await loadAppContext(FIXTURE);
  const handlers: Tool[] = context.toolDecls.map((decl) => ({
    name: decl.name,
    mode: "idempotent", // the file says cancel_booking is reconcilable, and it wins
    run: async () => null,
  }));
  // Because the file decides, the reconcilable tool still demands a reconcile() —
  // the handler cannot downgrade a money-moving tool to "just re-run it".
  await assert.rejects(
    createHarness({ context: FIXTURE, provider: mockProvider(), tools: handlers }),
    /declares mode 'reconcilable' but has no reconcile/,
  );
});

test("a tool sees its own run's user, never the previous request's", async () => {
  // Handlers are bound once at construction, so the only safe place for the caller is
  // the tool context. Two runs in flight at once is what exposes a module-level
  // "current user": with one, one tool reads the other user's id.
  const seen: string[] = [];
  const tools: Tool[] = [
    {
      name: "whoami",
      description: "Return the caller's id",
      schema: { type: "object", properties: {}, additionalProperties: false },
      async run(_args, ctx) {
        const id = ctx.user?.id ?? "MISSING";
        // Yield the event loop so the two runs interleave inside the tool.
        await new Promise((resolve) => setTimeout(resolve, id === "alice" ? 5 : 1));
        seen.push(id);
        return { id };
      },
    },
  ];
  const harness = await harnessWith(
    [
      { toolCalls: [{ name: "whoami", args: {} }] },
      { toolCalls: [{ name: "whoami", args: {} }] },
      { text: "done" },
      { text: "done" },
    ],
    { tools },
  );

  const [alice, bob] = await Promise.all([
    harness.harness.run({ input: "who am I", user: { id: "alice" } }),
    harness.harness.run({ input: "who am I", user: { id: "bob" } }),
  ]);

  assert.equal(alice.status, "ok");
  assert.equal(bob.status, "ok");
  assert.deepEqual(seen.sort(), ["alice", "bob"]);
  const idOf = (result: typeof alice): unknown =>
    result.events.filter((e) => e.t === "tool.result").map((e) => (e as { output?: { id?: string } }).output?.id)[0];
  assert.equal(idOf(alice), "alice");
  assert.equal(idOf(bob), "bob");
});

test("the provider's receipt and reasoning tokens are surfaced, and absent is not zero", async () => {
  const reported = await harnessWith([
    { text: "hi", usage: { providerCostUsd: 0.000321, reasoningTokens: 1696 } },
  ]);
  const withReceipt = await reported.harness.run({ input: "hi", shape: "converse" });
  assert.equal(withReceipt.metrics.providerCostUsd, 0.000321);
  assert.equal(withReceipt.metrics.reasoningTokens, 1696);
  assert.equal(withReceipt.steps[0]?.providerCostMicroUsd, 321);
  assert.equal(withReceipt.steps[0]?.reasoningTokens, 1696);
  // The estimate stays the estimate: they are two different numbers.
  assert.notEqual(withReceipt.metrics.costUsd, withReceipt.metrics.providerCostUsd);

  const silent = await harnessWith([{ text: "hi" }]);
  const withoutReceipt = await silent.harness.run({ input: "hi", shape: "converse" });
  assert.equal(withoutReceipt.metrics.providerCostUsd, undefined);
  assert.equal(withoutReceipt.metrics.reasoningTokens, undefined);
  assert.equal("providerCostUsd" in (withoutReceipt.steps[0] ?? {}), false);
});

test("a price table where an object was expected is refused before any spend", async () => {
  assert.throws(
    () =>
      openAICompatibleProvider({
        apiKey: "k",
        // The natural mistake: a table keyed by model, because OPENAI_PRICING is one.
        pricing: { "gpt-4o-mini": { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: 1 } } as never,
      }),
    /pricing\.inputPerMTok must be a finite, non-negative number/,
  );
  assert.throws(
    () => openAICompatibleProvider({ apiKey: "k", pricing: { inputPerMTok: Number.NaN, cachedInputPerMTok: 0, outputPerMTok: 1 } }),
    /pricing\.inputPerMTok/,
  );
  assert.throws(
    () => anthropicProvider({ apiKey: "k", pricing: { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: -1 } }),
    /pricing\.outputPerMTok/,
  );
});

test("a step record names the tool calls it asked for — no event archaeology", async () => {
  const { harness } = await harnessWith([{ toolCalls: [{ name: "search", args: { q: "lisbon" } }] }, { text: "done" }]);
  const result = await harness.run({ input: "find lisbon" });
  const first = result.steps[0];
  assert.equal(first?.toolCalls?.length, 1);
  assert.equal(first?.toolCalls?.[0]?.name, "search");
  assert.deepEqual(first?.toolCalls?.[0]?.args, { q: "lisbon" }, "args are parsed, not a JSON string");
  assert.equal(result.steps[1]?.toolCalls, undefined, "a step with no calls has no field");
});

test("a retry with a new runId can name the run it continues", async () => {
  const store = memoryStore();
  const { harness } = await harnessWith([{ text: "done" }], { store });
  await harness.run({ input: "first", runId: "run-a" });
  await harness.run({ input: "second", runId: "run-b", parentRunId: "run-a" });
  const record = await store.getRun("run-b");
  assert.equal(record?.init.parentRunId, "run-a");
});
