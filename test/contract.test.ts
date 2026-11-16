import assert from "node:assert/strict";
import test from "node:test";

import { createHarness } from "../src/loop/harness.ts";
import { anthropicProvider } from "../src/providers/anthropic.ts";
import { mockProvider, objectFromSchema, scriptedProvider, type MockTurn } from "../src/providers/mock.ts";
import { openAICompatibleProvider } from "../src/providers/openai.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { ChatRequest, Provider, Tool } from "../src/types.ts";

/**
 * `json_object` guarantees parseable JSON; `contract` guarantees your shape. These
 * tests are the difference, and they exist because a real integration shipped eleven
 * fields that all rendered as "" — valid JSON, invented keys, nothing in the logs.
 */

const SCHEMA = {
  type: "object",
  properties: {
    translation: { type: "string" },
    level: { type: "string", enum: ["beginner", "intermediate"] },
  },
  required: ["translation", "level"],
  additionalProperties: false,
} as const;

/** A provider that records what it was asked, then plays back scripted turns. */
function recordingProvider(turns: MockTurn[]): { provider: Provider; requests: ChatRequest[] } {
  const inner = scriptedProvider(turns);
  const requests: ChatRequest[] = [];
  const provider: Provider = {
    ...inner,
    async *stream(req, signal) {
      requests.push(req);
      yield* inner.stream(req, signal);
    },
  };
  return { provider, requests };
}

async function harnessOn(turns: MockTurn[], tools?: Tool[]) {
  const { provider, requests } = recordingProvider(turns);
  const harness = await createHarness({
    context: {
      dir: "mem",
      source: "programmatic",
      systemPrompt: "You translate Korean into English.",
      toolDecls: [],
      toolModes: {},
      policy: {},
      examples: "",
      model: {},
      playbooks: new Map(),
      evals: [],
      configHash: "test",
    },
    provider,
    tools: tools ?? [],
    store: memoryStore(),
  });
  return { harness, requests };
}

test("a contract states the schema in the tail, and accepts a conforming answer", async () => {
  const body = JSON.stringify({ translation: "hello", level: "beginner" });
  const { harness, requests } = await harnessOn([{ text: body }]);
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA, name: "translation" } });

  assert.equal(result.status, "ok");
  assert.deepEqual(result.output, { translation: "hello", level: "beginner" });
  assert.equal(result.metrics.steps, 1, "one call when the answer conforms");
  const tail = requests[0]?.messages.at(-1)?.content;
  assert.match(String(tail), /# Contract: translation\n\nReturn one JSON object matching this JSON Schema/);
  assert.match(String(tail), /"required":\["translation","level"\]/);
});

test("code fences are tolerated: a repair is not spent on punctuation", async () => {
  const fenced = '```json\n{"translation":"hello","level":"beginner"}\n```';
  const { harness } = await harnessOn([{ text: fenced }]);
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA } });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.output, { translation: "hello", level: "beginner" });
});

test("an invalid answer costs exactly one repair, in the same run, with the paths named", async () => {
  // The real failure: an array where the product wanted prose.
  const wrong = JSON.stringify({ translation: ["hello", "hi"], level: "beginner" });
  const right = JSON.stringify({ translation: "hello", level: "beginner" });
  const { harness, requests } = await harnessOn([{ text: wrong }, { text: right }]);

  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA, repair: 1 } });

  assert.equal(result.status, "ok");
  assert.deepEqual(result.output, { translation: "hello", level: "beginner" });
  assert.equal(result.metrics.steps, 2, "two steps, one run");
  // The issues ride in the tail as an artifact, so the cached prefix is untouched.
  const repairTail = String(requests[1]?.messages.at(-1)?.content);
  assert.match(repairTail, /# Artifact: contract_issues/);
  assert.match(repairTail, /\$\.translation: expected string/);
  assert.match(repairTail, /# Contract: output/, "the schema is restated in the same tail");
});

test("repair: 0 costs one call and fails closed, naming the paths", async () => {
  const wrong = JSON.stringify({ translation: 42, level: "beginner" });
  const { harness } = await harnessOn([{ text: wrong }]);
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA, repair: 0 } });

  assert.equal(result.status, "error");
  assert.equal(result.reason, "contract_invalid");
  assert.equal(result.metrics.steps, 1);
  const issues = (result.output as { issues?: Array<{ path: string }> }).issues ?? [];
  assert.equal(issues[0]?.path, "$.translation");
});

test("a repair that fails again stops: one retry, then error, never a loop", async () => {
  const wrong = JSON.stringify({ translation: 1, level: "nope" });
  const { harness, requests } = await harnessOn([{ text: wrong }, { text: wrong }, { text: wrong }]);
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA } });

  assert.equal(result.status, "error");
  assert.equal(result.reason, "contract_invalid");
  assert.equal(requests.length, 2, "the original call plus exactly one repair");
});

test("a contract does not change the app prefix hash — it is tail, not prefix", async () => {
  const { harness } = await harnessOn([{ text: '{"translation":"a","level":"beginner"}' }, { text: "plain" }]);
  const withContract = await harness.run({ input: "안녕", contract: { schema: SCHEMA } });
  const without = await harness.run({ input: "안녕" });
  assert.equal(withContract.metrics.appPrefixHash, without.metrics.appPrefixHash);
});

test("an unsupported schema keyword in a contract fails before the call", async () => {
  const { harness, requests } = await harnessOn([{ text: "{}" }]);
  await assert.rejects(
    harness.run({ input: "x", contract: { schema: { type: "object", patternProperties: { "^x": { type: "string" } } } } }),
    /patternProperties|unsupported/i,
  );
  assert.equal(requests.length, 0, "nothing was sent");
});

test("json_schema is passed through to an OpenAI-compatible provider verbatim", async () => {
  let sent: Record<string, unknown> | null = null;
  const provider = openAICompatibleProvider({
    apiKey: "k",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      const frame = {
        choices: [{ delta: { content: '{"translation":"hello","level":"beginner"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch,
  });

  const harness = await createHarness({
    context: {
      dir: "mem", source: "programmatic", systemPrompt: "translate", toolDecls: [], toolModes: {},
      policy: {}, examples: "", model: {}, playbooks: new Map(), evals: [], configHash: "test",
    },
    provider,
    store: memoryStore(),
  });
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA, name: "translation" } });

  assert.equal(result.status, "ok");
  assert.deepEqual((sent as unknown as { response_format: unknown }).response_format, {
    type: "json_schema",
    json_schema: { name: "translation", schema: SCHEMA, strict: true },
  });
});

test("a provider without response_format refuses instead of dropping it", async () => {
  const harness = await createHarness({
    context: {
      dir: "mem", source: "programmatic", systemPrompt: "translate", toolDecls: [], toolModes: {},
      policy: {}, examples: "", model: {}, playbooks: new Map(), evals: [], configHash: "test",
    },
    provider: anthropicProvider({ apiKey: "k" }),
    store: memoryStore(),
  });
  const result = await harness.run({ input: "x", responseFormat: { type: "json_object" } });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "schema_unsupported");
});

test("the mock honours a json_schema, so the contract path is testable offline", async () => {
  const harness = await createHarness({
    context: {
      dir: "mem", source: "programmatic", systemPrompt: "translate", toolDecls: [], toolModes: {},
      policy: {}, examples: "", model: {}, playbooks: new Map(), evals: [], configHash: "test",
    },
    provider: mockProvider(),
    store: memoryStore(),
  });
  const result = await harness.run({ input: "안녕", contract: { schema: SCHEMA } });
  assert.equal(result.status, "ok");
  assert.deepEqual(Object.keys(result.output as object).sort(), ["level", "translation"]);
  assert.deepEqual(objectFromSchema(SCHEMA), { translation: "mock", level: "beginner" });
});
