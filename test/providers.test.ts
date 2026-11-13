import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import test from "node:test";

import { anthropicProvider } from "../src/providers/anthropic.ts";
import { openAICompatibleProvider } from "../src/providers/openai.ts";
import { isHarnessError } from "../src/errors.ts";
import type { ChatEvent, ChatRequest } from "../src/types.ts";

/**
 * Adapter tests against a real HTTP server.
 *
 * No stubbed fetch: the code under test has to parse actual bytes off a socket,
 * because the failure mode this guards against — an SSE frame split across two
 * TCP reads — only exists at that layer.
 */

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

async function serve(
  handler: (req: Recorded, res: ServerResponse) => void | Promise<void>,
): Promise<{ base: string; requests: Recorded[]; close: () => Promise<void> }> {
  const requests: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const recorded: Recorded = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(recorded);
      void handler(recorded, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e === undefined ? resolve() : reject(e)));
      }),
  };
}

/** Write an SSE body in slices that cut mid-frame, as a real socket does. */
function writeSse(res: ServerResponse, body: string, sliceSize = 7): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (let i = 0; i < body.length; i += sliceSize) {
    res.write(body.slice(i, i + sliceSize));
  }
  res.end();
}

async function collect(stream: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

const REQUEST: ChatRequest = {
  model: "test-model",
  system: [
    { text: "# System\nYou are a test app.", breakpoint: true },
    { text: "# User\n{\"plan\":\"pro\"}", breakpoint: true },
  ],
  messages: [{ role: "user", content: "# Request\n\nhi" }],
  tools: [{ name: "search", description: "search it", schema: { type: "object", properties: {} } }],
  stream: true,
};

test("OpenAI: assembles split tool arguments and normalises cached tokens", async () => {
  const argsJson = JSON.stringify({ query: "lisbon" });
  const cut = Math.ceil(argsJson.length / 2);
  const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
  const sse = [
    frame({ choices: [{ delta: { content: "Hel" } }] }),
    frame({ choices: [{ delta: { content: "lo" } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "search", arguments: argsJson.slice(0, cut) } }] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(cut) } }] } }] }),
    frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    frame({
      choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } },
    }),
    "data: [DONE]\n\n",
  ].join("");

  const server = await serve((_req, res) => writeSse(res, sse));
  try {
    const provider = openAICompatibleProvider({ apiKey: "sk-test", baseUrl: `${server.base}/v1` });
    const events = await collect(provider.stream(REQUEST, new AbortController().signal));

    const text = events.filter((e) => e.t === "text").map((e) => (e.t === "text" ? e.text : "")).join("");
    assert.equal(text, "Hello");

    const args = events
      .filter((e) => e.t === "tool.delta" && e.argsFragment !== undefined)
      .map((e) => (e.t === "tool.delta" ? (e.argsFragment ?? "") : ""))
      .join("");
    assert.deepEqual(JSON.parse(args), { query: "lisbon" });

    const usage = events.find((e) => e.t === "usage");
    assert.ok(usage !== undefined && usage.t === "usage");
    // prompt_tokens includes the cached tokens; tokensIn must not double-count.
    assert.equal(usage.tokensIn, 200);
    assert.equal(usage.cacheRead, 800);
    assert.equal(usage.cacheWrite, 0);
    assert.equal(usage.tokensOut, 50);

    assert.deepEqual(events.at(-1), { t: "done", finishReason: "tool_calls" });
  } finally {
    await server.close();
  }
});

test("OpenAI: sends the prefix as one system message, then the tail as the user turn", async () => {
  const server = await serve((_req, res) => writeSse(res, `data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\ndata: [DONE]\n\n`));
  try {
    const provider = openAICompatibleProvider({ apiKey: "sk-test", baseUrl: `${server.base}/v1` });
    await collect(provider.stream(REQUEST, new AbortController().signal));

    const body = server.requests[0]?.body as { messages: Array<Record<string, unknown>>; tools: unknown[] };
    assert.equal(body.messages[0]?.["role"], "system");
    assert.equal(body.messages[0]?.["content"], "# System\nYou are a test app.\n\n# User\n{\"plan\":\"pro\"}");
    assert.equal(body.messages[1]?.["role"], "user");
    assert.deepEqual((body.tools[0] as { function: { name: string } }).function.name, "search");
    assert.equal(server.requests[0]?.headers["authorization"], "Bearer sk-test");
  } finally {
    await server.close();
  }
});

test("OpenAI: retries once on 503 and succeeds", async () => {
  let calls = 0;
  const server = await serve((_req, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "overloaded" } }));
      return;
    }
    writeSse(res, `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    const provider = openAICompatibleProvider({ apiKey: "sk-test", baseUrl: `${server.base}/v1` });
    const events = await collect(provider.stream(REQUEST, new AbortController().signal));
    assert.equal(calls, 2);
    assert.equal(events.filter((e) => e.t === "text").length, 1);
  } finally {
    await server.close();
  }
});

test("OpenAI: a 400 is a typed provider error carrying the body", async () => {
  const server = await serve((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad model" } }));
  });
  try {
    const provider = openAICompatibleProvider({ apiKey: "sk-test", baseUrl: `${server.base}/v1` });
    await assert.rejects(
      collect(provider.stream(REQUEST, new AbortController().signal)),
      (e: unknown) => isHarnessError(e) && e.code === "provider_error" && /bad model/.test(e.message),
    );
    assert.equal(server.requests.length, 1, "a 400 must not be retried");
  } finally {
    await server.close();
  }
});

test("Anthropic: cache breakpoints, tool_use blocks and disjoint usage counts", async () => {
  const partialJson = JSON.stringify({ query: "x" });
  const frame = (type: string, payload: unknown): string => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  const sse = [
    frame("message_start", {
      type: "message_start",
      message: { usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 1 } },
    }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }),
    frame("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "search" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: partialJson } }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");

  const server = await serve((_req, res) => writeSse(res, sse, 11));
  try {
    const provider = anthropicProvider({ apiKey: "sk-ant-test", baseUrl: server.base });
    const events = await collect(provider.stream(REQUEST, new AbortController().signal));

    assert.equal(events.filter((e) => e.t === "text").length, 1);
    const usage = events.find((e) => e.t === "usage");
    assert.ok(usage !== undefined && usage.t === "usage");
    // Anthropic excludes cache tokens from input_tokens, so they pass straight through.
    assert.equal(usage.tokensIn, 200);
    assert.equal(usage.cacheRead, 800);
    assert.equal(usage.cacheWrite, 100);
    assert.equal(usage.tokensOut, 42);

    const start = events.find((e) => e.t === "tool.delta" && e.name !== undefined);
    assert.ok(start !== undefined && start.t === "tool.delta");
    assert.equal(start.name, "search");
    assert.equal(start.id, "toolu_1");

    assert.deepEqual(events.at(-1), { t: "done", finishReason: "tool_calls" });

    const body = server.requests[0]?.body as {
      system: Array<Record<string, unknown>>;
      tools: Array<Record<string, unknown>>;
    };
    assert.deepEqual(body.system[0]?.["cache_control"], { type: "ephemeral" });
    assert.deepEqual(body.system[1]?.["cache_control"], { type: "ephemeral" });
    assert.equal(body.tools[0]?.["name"], "search");
    assert.ok(body.tools[0]?.["input_schema"] !== undefined);
    assert.equal(server.requests[0]?.headers["x-api-key"], "sk-ant-test");
    assert.equal(server.requests[0]?.headers["anthropic-version"], "2023-06-01");
  } finally {
    await server.close();
  }
});

test("Anthropic: tool results are grouped into one user turn", async () => {
  const server = await serve((_req, res) => writeSse(res, `data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
  try {
    const provider = anthropicProvider({ apiKey: "k", baseUrl: server.base });
    await collect(
      provider.stream(
        {
          ...REQUEST,
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: "thinking",
              toolCalls: [
                { id: "t1", name: "search", args: '{"a":1}' },
                { id: "t2", name: "search", args: '{"a":2}' },
              ],
            },
            { role: "tool", content: "r1", toolCallId: "t1", toolName: "search" },
            { role: "tool", content: "r2", toolCallId: "t2", toolName: "search" },
          ],
        },
        new AbortController().signal,
      ),
    );

    const body = server.requests[0]?.body as { messages: Array<{ role: string; content: unknown[] }> };
    assert.deepEqual(body.messages.map((m) => m.role), ["user", "assistant", "user"]);
    const toolTurn = body.messages[2]?.content as Array<Record<string, unknown>>;
    assert.equal(toolTurn.length, 2, "both tool results belong to one user message");
    assert.equal(toolTurn[0]?.["type"], "tool_result");
    assert.equal(toolTurn[1]?.["tool_use_id"], "t2");
  } finally {
    await server.close();
  }
});

test("a malformed stream frame is a provider error, not a silent truncation", async () => {
  const server = await serve((_req, res) => writeSse(res, "data: {not json}\n\n"));
  try {
    const provider = openAICompatibleProvider({ apiKey: "k", baseUrl: `${server.base}/v1` });
    await assert.rejects(
      collect(provider.stream(REQUEST, new AbortController().signal)),
      (e: unknown) => isHarnessError(e) && e.code === "provider_error" && /malformed stream frame/.test(e.message),
    );
  } finally {
    await server.close();
  }
});

test("an error frame mid-stream is surfaced instead of looking like an empty answer", async () => {
  const server = await serve((_req, res) =>
    writeSse(res, `data: ${JSON.stringify({ error: { message: "context length exceeded" } })}\n\n`),
  );
  try {
    const provider = openAICompatibleProvider({ apiKey: "k", baseUrl: `${server.base}/v1` });
    await assert.rejects(
      collect(provider.stream(REQUEST, new AbortController().signal)),
      (e: unknown) => isHarnessError(e) && e.code === "provider_error" && /context length exceeded/.test(e.message),
    );
  } finally {
    await server.close();
  }
});
