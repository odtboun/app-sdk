import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";

import { isHarnessError } from "../src/errors.ts";
import { RemoteHarness, createRemoteHarness } from "../src/remote/client.ts";
import type { Event } from "../src/types.ts";

/**
 * A fake runtime that implements the documented wire contract exactly. This
 * proves the client against the contract; it is not a claim that the production
 * runtime matches it byte for byte — that is what the `mapEvent` hook is for.
 */

interface Fake {
  base: string;
  calls: string[];
  close: () => Promise<void>;
  setRun: (patch: { status?: string; output?: unknown; usage?: Record<string, number> }) => void;
}

async function fakeRuntime(options: { sessionStatus?: number; events?: string[]; nested?: boolean } = {}): Promise<Fake> {
  const calls: string[] = [];
  let runPatch: { status?: string; output?: unknown; usage?: Record<string, number> } = {};

  const frames =
    options.events ??
    [
      `id: 1\nevent: step.started\ndata: {"step":0}\n\n`,
      `id: 2\nevent: message\ndata: {"text":"Hel"}\n\n`,
      `id: 3\nevent: message\ndata: {"text":"lo"}\n\n`,
      `id: 4\nevent: stream.end\ndata: {"run_id":"run-1"}\n\n`,
    ];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    calls.push(`${req.method ?? ""} ${req.url ?? ""}`);
    const url = req.url ?? "";

    if (url === "/v1/session" && req.method === "POST") {
      if (options.sessionStatus !== undefined && options.sessionStatus !== 200) {
        res.writeHead(options.sessionStatus);
        res.end(JSON.stringify({ error: "nope" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "jwt-1", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
      return;
    }

    if (url === "/v1/runs" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ run_id: "run-1", stream_url: "" }));
      return;
    }

    if (url === "/v1/runs/run-1/approve" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url === "/v1/runs/run-1/cancel" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url === "/v1/runs/run-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) res.write(frame);
      res.end();
      return;
    }

    if (url === "/v1/runs/run-1") {
      res.writeHead(200, { "content-type": "application/json" });
      const run = {
        id: "run-1",
        status: runPatch.status ?? "completed",
        output: runPatch.output ?? "Hello",
      };
      const usage = runPatch.usage ?? { tokens_in: 100, tokens_out: 5, cost_usd: 0.00001, ttft_ms: 120 };
      // The deployment wraps the row: `{ run, steps, artifacts, approvals, usage }`.
      const approvals = [{ id: "ap-1", status: "pending", step: "publish", payload: {} }];
      res.end(JSON.stringify(options.nested === true ? { run, usage, steps: [], artifacts: [], approvals } : { ...run, usage, approvals }));
      return;
    }

    res.writeHead(404);
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    calls,
    setRun: (patch) => {
      runPatch = patch;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e === undefined ? resolve() : reject(e)));
      }),
  };
}

test("a remote run streams text and reads its outcome from the run resource", async () => {
  const fake = await fakeRuntime();
  try {
    const harness = await createRemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const result = await harness.run({ input: "hi" });

    assert.equal(result.status, "ok");
    assert.equal(result.output, "Hello");
    assert.equal(result.metrics.tokensIn, 100);
    assert.equal(result.metrics.tokensOut, 5);
    assert.equal(result.metrics.costUsd, 0.00001);
    assert.equal(result.metrics.ttftMs, 120);

    const text = result.events
      .filter((e) => e.t === "text.delta")
      .map((e) => (e.t === "text.delta" ? e.text : ""))
      .join("");
    assert.equal(text, "Hello");

    const ends = result.events.filter((e) => e.t === "run.end");
    assert.equal(ends.length, 1);
    assert.equal(result.events.at(-1)?.t, "run.end");
    assert.ok(result.events.some((e) => e.t === "step.start"));
  } finally {
    await fake.close();
  }
});

test("the deployment's nested envelope is read as the run, not as a missing status", async () => {
  const fake = await fakeRuntime({ nested: true });
  try {
    const harness = await createRemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const result = await harness.run({ input: "hi" });
    assert.equal(result.status, "ok", "a completed run is ok, not an error");
    assert.equal(result.output, "Hello");
    assert.equal(result.metrics.tokensIn, 100);
  } finally {
    await fake.close();
  }
});

test("the session is minted once and reused across runs", async () => {
  const fake = await fakeRuntime();
  try {
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    await harness.run({ input: "one" });
    await harness.run({ input: "two" });
    assert.equal(fake.calls.filter((c) => c === "POST /v1/session").length, 1);
    assert.equal(fake.calls.filter((c) => c === "POST /v1/runs").length, 2);
  } finally {
    await fake.close();
  }
});

test("a failed run maps to error, a cancelled one to aborted", async () => {
  const fake = await fakeRuntime();
  try {
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    fake.setRun({ status: "failed", output: null });
    assert.equal((await harness.run({ input: "x" })).status, "error");

    fake.setRun({ status: "canceled", output: null });
    assert.equal((await harness.run({ input: "x" })).status, "aborted");

    fake.setRun({ status: "waiting", output: null });
    assert.equal((await harness.run({ input: "x" })).status, "waiting");
  } finally {
    await fake.close();
  }
});

test("runId becomes the runtime's idempotency key, so a retry does not fork the run", async () => {
  const fake = await fakeRuntime();
  try {
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    await harness.run({ input: "x", runId: "stable-key" });
    assert.equal(fake.calls.filter((c) => c === "POST /v1/runs").length, 1);
    // The body is not inspected here (the fake ignores it); the contract is that
    // the same id travels as idempotency_key, which is what the runtime dedupes on.
  } finally {
    await fake.close();
  }
});

test("a rejected session is a typed error, not a silent empty run", async () => {
  const fake = await fakeRuntime({ sessionStatus: 401 });
  try {
    await assert.rejects(
      createRemoteHarness({ baseUrl: fake.base, appKey: "pk_wrong", externalUserId: "u-1" }),
      (e: unknown) => isHarnessError(e) && e.code === "provider_error" && /401/.test(e.message),
    );
  } finally {
    await fake.close();
  }
});

test("an unknown event kind is dropped, and mapEvent can adopt it", async () => {
  const fake = await fakeRuntime({
    events: [
      `id: 1\nevent: vendor.thinking\ndata: {"text":"hmm"}\n\n`,
      `id: 2\nevent: stream.end\ndata: {}\n\n`,
    ],
  });
  try {
    const plain = new RemoteHarness({ baseUrl: fake.base, appKey: "pk", externalUserId: "u" });
    const first = await plain.run({ input: "x" });
    assert.equal(first.events.filter((e) => e.t === "text.delta").length, 0);

    const custom = new RemoteHarness({
      baseUrl: fake.base,
      appKey: "pk",
      externalUserId: "u",
      mapEvent: (kind, data) => (kind === "vendor.thinking" && typeof data["text"] === "string" ? { t: "text.delta", text: data["text"] } : null),
    });
    const second = await custom.run({ input: "x" });
    const events: Event[] = second.events;
    assert.ok(events.some((e) => e.t === "text.delta" && e.text === "hmm"));
  } finally {
    await fake.close();
  }
});

test("scout is local-only, and says so", async () => {
  const fake = await fakeRuntime();
  try {
    const harness = new RemoteHarness({ baseUrl: fake.base, appKey: "pk", externalUserId: "u" });
    await assert.rejects(harness.scout(), /runs inside the local loop/);
  } finally {
    await fake.close();
  }
});

test("approve, cancel and getRun hit the documented routes with the session token", async () => {
  const fake = await fakeRuntime({ nested: true });
  try {
    const harness = await createRemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const record = await harness.getRun("run-1");
    assert.equal((record["run"] as { status: string }).status, "completed");
    assert.equal((record["approvals"] as { id: string }[])[0]?.id, "ap-1");

    await harness.approve("run-1", "ap-1", "approve", "ship it");
    await harness.cancel("run-1");
    assert.ok(fake.calls.includes("POST /v1/runs/run-1/approve"));
    assert.ok(fake.calls.includes("POST /v1/runs/run-1/cancel"));
  } finally {
    await fake.close();
  }
});

test("wait returns the deployment status and output", async () => {
  const fake = await fakeRuntime({ nested: true });
  try {
    const harness = await createRemoteHarness({ baseUrl: fake.base, appKey: "pk_test", externalUserId: "u-1" });
    const waited = await harness.wait("run-1", { intervalMs: 10, timeoutMs: 1000 });
    assert.equal(waited.status, "completed");
    assert.equal(waited.output, "Hello");
  } finally {
    await fake.close();
  }
});
