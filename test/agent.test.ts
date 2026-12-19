import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isHarnessError } from "../src/errors.ts";
import { RemoteHarness } from "../src/remote/client.ts";
import type { Event } from "../src/types.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface FakeOptions {
  frames?: string[];
  status?: string;
  output?: unknown;
  toolCalls?: unknown[];
}

/** A fake deployment: session, agent run + SSE, run resource, tool results, CLI. */
async function fakeDeployment(options: FakeOptions = {}): Promise<{
  base: string;
  requests: Recorded[];
  close: () => Promise<void>;
}> {
  const requests: Recorded[] = [];
  const frames =
    options.frames ??
    [
      `id: 1\nevent: token\ndata: {"delta":"Let me check. "}\n\n`,
      `id: 2\nevent: tool.call\ndata: {"call_id":"r0c0:call_1","tool":"search","args":{"query":"Lisbon"},"executor":"http","mode":"idempotent"}\n\n`,
      `id: 3\nevent: tool.completed\ndata: {"call_id":"r0c0:call_1","tool":"search","result":{"hits":1},"cost_micros":7}\n\n`,
      `id: 4\nevent: token\ndata: {"delta":"Done."}\n\n`,
      `id: 5\nevent: stream.end\ndata: {"run_id":"run-1"}\n\n`,
    ];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      const rec: Recorded = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      requests.push(rec);
      const url = rec.url;

      if (req.method === "POST" && url === "/v1/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: "jwt-agent", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
        return;
      }
      if (req.method === "POST" && url === "/v1/runs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ run_id: "run-1", stream_url: "" }));
        return;
      }
      if (req.method === "GET" && url === "/v1/runs/run-1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const frame of frames) res.write(frame);
        res.end();
        return;
      }
      if (req.method === "GET" && url === "/v1/runs/run-1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            run: {
              id: "run-1",
              status: options.status ?? "completed",
              output: options.output ?? { text: "Done.", tool_calls: [{ round: 0, index: 0 }] },
            },
            steps: [],
            approvals: [],
            artifacts: [],
            side_effects: [],
            usage: { tokens_in: 12, tokens_out: 4, cost_usd: 0.00002, ttft_ms: 90 },
            tool_calls:
              options.toolCalls ??
              [
                {
                  call_id: "r0c0:call_1",
                  tool: "search",
                  args: { query: "Lisbon" },
                  mode: "idempotent",
                  executor: "http",
                  status: "completed",
                  result: { hits: 1 },
                  error: null,
                  round: 0,
                  idx: 0,
                  idempotency_key: "idem-1",
                  created_at: "2026-12-20T00:00:00Z",
                  finished_at: "2026-12-20T00:00:01Z",
                },
              ],
          }),
        );
        return;
      }
      const toolMatch = /^\/v1\/runs\/run-1\/tools\/([^/]+)\/result$/.exec(url);
      if (req.method === "POST" && toolMatch !== null) {
        const callId = decodeURIComponent(toolMatch[1] as string);
        if (callId === "missing") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found", message: "tool call not found: missing" } }));
          return;
        }
        const parsed = JSON.parse(body) as { result?: unknown; error?: string };
        const duplicate = requests.filter((r) => r.method === "POST" && r.url === url).length > 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            duplicate
              ? { ok: true, duplicate: true, call_id: callId }
              : {
                  ok: true,
                  run_id: "run-1",
                  call_id: callId,
                  status: parsed.error === undefined ? "completed" : "failed",
                },
          ),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "no" } }));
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

test("agent() creates a workflow agent run, streams tool events and returns the run output", async () => {
  const fake = await fakeDeployment();
  try {
    const seen: Event[] = [];
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const result = await harness.agent("book me a flight to Lisbon", {
      maxRounds: 4,
      maxToolCalls: 9,
      idempotencyKey: "agent-key",
      onEvent: (event) => seen.push(event),
    });

    const create = fake.requests.find((r) => r.method === "POST" && r.url === "/v1/runs");
    const body = JSON.parse(create?.body ?? "{}") as {
      workflow?: string;
      idempotency_key?: string;
      input?: { message?: string; max_rounds?: number; max_tool_calls?: number };
    };
    assert.equal(body.workflow, "agent");
    assert.equal(body.idempotency_key, "agent-key");
    assert.deepEqual(body.input, {
      message: "book me a flight to Lisbon",
      max_rounds: 4,
      max_tool_calls: 9,
    });

    assert.equal(result.status, "ok");
    assert.deepEqual(result.output, { text: "Done.", tool_calls: [{ round: 0, index: 0 }] });
    const text = result.events
      .filter((e) => e.t === "text.delta")
      .map((e) => (e.t === "text.delta" ? e.text : ""))
      .join("");
    assert.equal(text, "Let me check. Done.");

    const call = result.events.find((e) => e.t === "tool.call");
    assert.ok(call !== undefined && call.t === "tool.call");
    assert.equal(call.callId, "r0c0:call_1");
    assert.equal(call.name, "search");
    assert.equal(call.executor, "http");
    assert.equal(call.mode, "idempotent");

    const completed = result.events.find((e) => e.t === "tool.completed");
    assert.ok(completed !== undefined && completed.t === "tool.completed");
    assert.equal(completed.callId, "r0c0:call_1");
    assert.equal(completed.tool, "search");
    assert.equal(completed.costMicros, 7);
    assert.deepEqual(completed.result, { hits: 1 });
    assert.ok(seen.some((e) => e.t === "tool.completed"));
  } finally {
    await fake.close();
  }
});

test("a waiting client tool call is exposed, and result/error submissions are idempotent", async () => {
  const fake = await fakeDeployment({
    status: "waiting",
    output: { text: "", tool_calls: [] },
    frames: [
      `id: 1\nevent: tool.call\ndata: {"call_id":"r0c0:call_2","tool":"contacts","args":{},"executor":"client","mode":"idempotent"}\n\n`,
      `id: 2\nevent: stream.end\ndata: {"run_id":"run-1"}\n\n`,
    ],
  });
  try {
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const parked = await harness.agent("find my contacts");
    assert.equal(parked.status, "waiting");
    const call = parked.events.find((e) => e.t === "tool.call");
    assert.ok(call !== undefined && call.t === "tool.call");
    assert.equal(call.executor, "client");
    assert.equal(call.callId, "r0c0:call_2");

    const ack = await harness.submitToolResult("run-1", call.callId ?? "", { contacts: ["Ada Lovelace"] });
    assert.deepEqual(ack, {
      ok: true,
      runId: "run-1",
      callId: "r0c0:call_2",
      status: "completed",
    });
    const submitted = fake.requests.filter((r) => r.url.endsWith("/result")).at(-1);
    assert.equal(submitted?.headers.authorization, "Bearer jwt-agent");
    assert.deepEqual(JSON.parse(submitted?.body ?? "{}"), { result: { contacts: ["Ada Lovelace"] } });

    const duplicate = await harness.submitToolResult("run-1", call.callId ?? "", { contacts: ["Ada Lovelace"] });
    assert.equal(duplicate.duplicate, true);

    const failed = await harness.submitToolError("run-1", "r0c0:call_3", "user denied contacts access");
    assert.equal(failed.status, "failed");
    const errorBody = JSON.parse(fake.requests.filter((r) => r.url.endsWith("/result")).at(-1)?.body ?? "{}") as {
      error?: string;
    };
    assert.equal(errorBody.error, "user denied contacts access");

    await assert.rejects(
      () => harness.submitToolResult("run-1", "missing", { ok: true }),
      (err: unknown) =>
        isHarnessError(err) && err.code === "provider_error" && /HTTP 404/.test(err.message) && /missing/.test(err.message),
    );

    const rows = await harness.getToolCalls("run-1");
    assert.equal(rows[0]?.call_id, "r0c0:call_1");
    assert.equal(rows[0]?.status, "completed");
  } finally {
    await fake.close();
  }
});

test("agent() rejects an empty message before any request", async () => {
  const harness = new RemoteHarness({ baseUrl: "http://127.0.0.1:9", appKey: "pk_test", externalUserId: "u-1" });
  await assert.rejects(() => harness.agent("   "), /non-empty message/);
});

/** Spawn the CLI asynchronously so the in-process fake server can answer. */
function runCli(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        LEFTSPIN_PROVIDER: "",
        LEFTSPIN_API: "",
        LEFTSPIN_APP: "",
        LEFTSPIN_PUBLISHABLE_KEY: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test("CLI: agent runs the hosted workflow and prints tool calls", async () => {
  const fake = await fakeDeployment();
  const dir = await mkdtemp(join(tmpdir(), "leftspin-agent-cli-"));
  try {
    await mkdir(join(dir, "leftspin"), { recursive: true });
    await writeFile(
      join(dir, "leftspin", "hosted.json"),
      JSON.stringify({ api: fake.base, app: "app_1", publishable_key: "pk_test" }),
    );
    const res = await runCli(["agent", "book", "a", "flight", "--max-rounds", "3", "--max-tool-calls", "5"], dir);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /\[tool\] search http\/idempotent/);
    assert.match(res.stdout, /\[result\] ok/);
    assert.match(res.stdout, /run run-1 · ok/);
    assert.match(res.stdout, /1 tool call\(s\)/);
    const create = fake.requests.find((r) => r.method === "POST" && r.url === "/v1/runs");
    const body = JSON.parse(create?.body ?? "{}") as { workflow?: string; input?: Record<string, unknown> };
    assert.equal(body.workflow, "agent");
    assert.deepEqual(body.input, { message: "book a flight", max_rounds: 3, max_tool_calls: 5 });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await fake.close();
  }
});

test("CLI: agent without a hosted deployment says what to do", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-agent-cli-"));
  try {
    const res = await runCli(["agent", "hello"], dir);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /hosted deployment/);
    assert.match(res.stderr, /leftspin run/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent() stops streaming when the run parks in waiting instead of holding the SSE open", async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/v1/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "jwt-agent", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/runs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ run_id: "run-parked", stream_url: "" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/runs/run-parked/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Deliberately never end: the real deployment keeps follow streams open while
      // a run is waiting, so the client must close on run.waiting.
      res.write(
        `id: 1\nevent: tool.call\ndata: {"call_id":"r0c0:call_9","tool":"contacts","args":{},"executor":"client","mode":"idempotent"}\n\n`,
      );
      res.write(`id: 2\nevent: run.waiting\ndata: {"reason":"tool","waiting_on":"tool:r0c0:call_9"}\n\n`);
      return;
    }
    if (req.method === "GET" && req.url === "/v1/runs/run-parked") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          run: { id: "run-parked", status: "waiting", output: null },
          usage: {},
          tool_calls: [{ call_id: "r0c0:call_9", tool: "contacts", status: "waiting" }],
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    const harness = new RemoteHarness({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      appKey: "pk_test",
      externalUserId: "u-1",
    });
    const parked = await harness.agent("find my contacts");
    assert.equal(parked.status, "waiting");
    const call = parked.events.find((e) => e.t === "tool.call");
    assert.ok(call !== undefined && call.t === "tool.call");
    assert.equal(call.callId, "r0c0:call_9");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CLI: push --dry-run includes hosted tool fields and keeps the same prefix hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-push-hosted-"));
  const dryRun = async (): Promise<{ spec: { tools: Array<Record<string, unknown>> }; prefix: string }> => {
    const res = await runCli(["push", "--dry-run"], dir);
    assert.equal(res.code, 0, res.stderr);
    const marker = res.stdout.lastIndexOf("\nprefix");
    assert.ok(marker > 0);
    return {
      spec: JSON.parse(res.stdout.slice(0, marker)) as { tools: Array<Record<string, unknown>> },
      prefix: res.stdout.slice(marker),
    };
  };
  try {
    await mkdir(join(dir, "leftspin", "tools"), { recursive: true });
    await writeFile(
      join(dir, "leftspin", "app.md"),
      "---\nname: PushTest\n---\nYou are a test assistant.\n",
    );
    const tool = (hosted: string): string =>
      [
        "description: Echo a message",
        "mode: reconcilable",
        "schema:",
        "  type: object",
        "  properties:",
        "    message: {type: string}",
        "  required: [message]",
        "  additionalProperties: false",
        hosted,
      ].join("\n");
    const path = join(dir, "leftspin", "tools", "echo.yaml");
    await writeFile(path, tool(""));
    const before = await dryRun();

    await writeFile(
      path,
      tool(
        [
          "executor: http",
          "endpoint: https://api.example.com/tools/echo",
          "secret: echo_signing_key",
          "timeout_ms: 9000",
          "max_result_bytes: 2048",
          "approval: always",
          "cost_micros: 15",
        ].join("\n"),
      ),
    );
    const after = await dryRun();
    assert.deepEqual(after.spec.tools[0], {
      name: "echo",
      description: "Echo a message",
      schema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
        additionalProperties: false,
      },
      mode: "reconcilable",
      hot: false,
      executor: "http",
      endpoint: "https://api.example.com/tools/echo",
      secret: "echo_signing_key",
      timeout_ms: 9000,
      max_result_bytes: 2048,
      approval: "always",
      cost_micros: 15,
    });
    const hashOf = (prefix: string): string => /prefix\s+([0-9a-f]+)/.exec(prefix)?.[1] ?? "";
    assert.equal(hashOf(after.prefix), hashOf(before.prefix));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
