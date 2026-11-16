import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { sqliteStore } from "../src/store/sqlite.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { Event, RunInit, Store } from "../src/types.ts";

async function withStore(fn: (store: Store, path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-journal-"));
  const path = join(dir, "journal.db");
  const store = sqliteStore({ path });
  try {
    await fn(store, path);
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

const INIT: RunInit = {
  runId: "run-a",
  appId: "app-1",
  userId: "user-9",
  shape: "plan",
  trigger: "user",
  inputHash: "ih",
  appPrefixHash: "ph",
  userBlockHash: "uh",
  prefixTokensEst: 1234,
  model: "gpt-test",
  startedAt: 1_700_000_000_000,
  configHash: "ch",
};

const EVENT: Event = { t: "step.start", step: 0 };

test("a run round-trips through the journal", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    await store.appendEvents("run-a", [EVENT, { t: "run.end", status: "ok" }], 5);
    await store.putStep({
      runId: "run-a",
      step: 0,
      model: "gpt-test",
      tokensIn: 10,
      tokensOut: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
      costMicroUsd: 1234,
      ttftMs: 87,
      durationMs: 500,
      finishReason: "stop",
      text: "hi",
    });
    await store.finishRun("run-a", { status: "ok", output: { answer: 42 }, endedAt: 99 });

    const record = await store.getRun("run-a", { events: true });
    assert.ok(record !== null);
    assert.equal(record.init.runId, "run-a");
    assert.equal(record.init.userId, "user-9");
    assert.equal(record.init.userBlockHash, "uh");
    assert.equal(record.status, "ok");
    assert.deepEqual(record.output, { answer: 42 });
    assert.equal(record.endedAt, 99);
    assert.equal(record.steps.length, 1);
    assert.equal(record.steps[0]?.costMicroUsd, 1234);
    assert.equal(record.steps[0]?.text, "hi");
    assert.deepEqual(record.events?.map((e) => e.t), ["step.start", "run.end"]);
  });
});

test("the journal is on disk, so a second process sees the run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-journal-"));
  const path = join(dir, "journal.db");
  try {
    const first = sqliteStore({ path });
    await first.createRun(INIT);
    await first.putIntent({
      runId: "run-a",
      step: 0,
      callId: "c1",
      tool: "search",
      args: { query: "x" },
      argsHash: "ah",
      idempotencyKey: "key-1",
      createdAt: 1,
    });
    first.close?.();

    const second = sqliteStore({ path });
    const record = await second.getRun("run-a");
    second.close?.();
    assert.equal(record?.intents.length, 1);
    assert.deepEqual(record?.intents[0]?.args, { query: "x" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("creating the same run twice is a no-op, so a resumed run does not fork", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    await store.createRun({ ...INIT, model: "different" });
    const record = await store.getRun("run-a");
    assert.equal(record?.init.model, "gpt-test");
  });
});

test("an intent is written once per logic call, even if the model repeats itself", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    const intent = {
      runId: "run-a",
      step: 0,
      callId: "c1",
      tool: "search",
      args: { q: 1 },
      argsHash: "h",
      idempotencyKey: "key-1",
      createdAt: 1,
    };
    await store.putIntent(intent);
    await store.putIntent({ ...intent, callId: "c2", createdAt: 2 });
    const record = await store.getRun("run-a");
    assert.equal(record?.intents.length, 1);
    assert.equal(record?.intents[0]?.callId, "c1");
  });
});

test("a result is upserted, so a retry corrects rather than duplicates", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    const base = {
      runId: "run-a",
      step: 0,
      callId: "c1",
      tool: "search",
      idempotencyKey: "key-1",
      durationMs: 5,
      createdAt: 1,
    };
    await store.putResult({ ...base, ok: false, error: "boom" });
    await store.putResult({ ...base, ok: true, output: { fine: true } });
    const record = await store.getRun("run-a");
    assert.equal(record?.results.length, 1);
    assert.equal(record?.results[0]?.ok, true);
    assert.deepEqual(record?.results[0]?.output, { fine: true });
    assert.equal(record?.results[0]?.error, undefined);
  });
});

test("events keep their order across appends", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    await store.appendEvents("run-a", [{ t: "step.start", step: 0 }], 1);
    await store.appendEvents("run-a", [{ t: "step.start", step: 1 }], 2);
    await store.appendEvents("run-a", [{ t: "step.start", step: 2 }], 3);
    const record = await store.getRun("run-a", { events: true });
    assert.deepEqual(
      record?.events?.map((e) => (e.t === "step.start" ? e.step : -1)),
      [0, 1, 2],
    );
  });
});

test("an unknown run is null for a read and an error for a write", async () => {
  await withStore(async (store) => {
    assert.equal(await store.getRun("nope"), null);
    await assert.rejects(store.finishRun("nope", { status: "ok", endedAt: 1 }), /unknown run/);
  });
});

test("listRuns is newest first", async () => {
  await withStore(async (store) => {
    await store.createRun({ ...INIT, runId: "old", startedAt: 1 });
    await store.createRun({ ...INIT, runId: "new", startedAt: 2 });
    const runs = await store.listRuns({ limit: 10 });
    assert.deepEqual(runs.map((r) => r.runId), ["new", "old"]);
  });
});

test("the journal is in WAL mode with a bounded busy timeout", async () => {
  await withStore(async (store) => {
    const db = (store as unknown as { db: { prepare: (sql: string) => { get: () => Record<string, unknown> } } }).db;
    assert.equal(db.prepare("pragma journal_mode").get()["journal_mode"], "wal");
    assert.equal(db.prepare("pragma busy_timeout").get()["timeout"], 5000);
  });
});

test("a journal from a newer schema is refused rather than misread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-journal-"));
  const path = join(dir, "journal.db");
  try {
    const first = sqliteStore({ path });
    (first as unknown as { db: { exec: (sql: string) => void } }).db.exec("pragma user_version = 99");
    first.close?.();
    assert.throws(() => sqliteStore({ path }), /newer version/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the memory store satisfies the same contract", async () => {
  const store = memoryStore();
  await store.createRun(INIT);
  await store.appendEvents("run-a", [EVENT], 1);
  await store.putIntent({
    runId: "run-a",
    step: 0,
    callId: "c",
    tool: "t",
    args: {},
    argsHash: "h",
    idempotencyKey: "k",
    createdAt: 1,
  });
  await store.putResult({
    runId: "run-a",
    step: 0,
    callId: "c",
    tool: "t",
    ok: true,
    output: 1,
    idempotencyKey: "k",
    durationMs: 1,
    createdAt: 1,
  });
  await store.finishRun("run-a", { status: "ok", endedAt: 2 });

  const record = await store.getRun("run-a", { events: true });
  assert.equal(record?.status, "ok");
  assert.equal(record?.intents.length, 1);
  assert.equal(record?.results.length, 1);
  assert.equal(record?.events?.length, 1);
  assert.deepEqual((await store.listRuns()).map((r) => r.runId), ["run-a"]);
});

test("a media.generated event round-trips, and the artifact is metadata only", async () => {
  await withStore(async (store) => {
    await store.createRun(INIT);
    const generated: Event = {
      t: "media.generated",
      data: {
        id: "att_2af8623086fe",
        modality: "image",
        mime: "image/png",
        provider: "mock",
        model: "mock-png-v1",
        costMicroUsd: 3000,
        tool: "generate_image",
      },
    };
    await store.appendEvents("run-a", [generated], 5);
    const record = await store.getRun("run-a", { events: true });

    assert.deepEqual(record?.events, [generated]);
    // Invariant 2: the journal holds an id and metadata, not a payload.
    const serialised = JSON.stringify(record?.events);
    assert.equal(serialised.includes("base64"), false);
    assert.ok(serialised.length < 400, "an event that carried bytes would not be this small");
  });
});

test("a step's receipt, reasoning tokens and tool calls survive the journal", async () => {
  await withStore(async (store) => {
    const runId = "run-cols";
    await store.createRun({
      runId,
      appId: "app",
      shape: "converse",
      trigger: "user",
      inputHash: "i",
      appPrefixHash: "p",
      userBlockHash: null,
      prefixTokensEst: 1,
      model: "m",
      startedAt: 1,
    });
    await store.putStep({
      runId,
      step: 0,
      model: "m",
      tokensIn: 10,
      tokensOut: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicroUsd: 5,
      providerCostMicroUsd: 400,
      reasoningTokens: 1696,
      toolCalls: [{ id: "call_0", name: "search", args: { q: "lisbon" } }],
      ttftMs: 12,
      durationMs: 30,
      finishReason: "tool_calls",
    });

    const record = await store.getRun(runId);
    const step = record?.steps[0];
    assert.equal(step?.providerCostMicroUsd, 400);
    assert.equal(step?.reasoningTokens, 1696);
    assert.deepEqual(step?.toolCalls, [{ id: "call_0", name: "search", args: { q: "lisbon" } }]);
  });
});

test("a journal from the previous schema opens and is upgraded in place", async () => {
  // Schema 1 is what 0.1.x wrote: no receipt, no reasoning, no tool calls. An upgrade
  // that cannot read yesterday's journal is not an upgrade, it is a migration.
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "leftspin-v1-"));
  const path = join(dir, "journal.db");
  const raw = new DatabaseSync(path);
  raw.exec(`
    create table runs (run_id text primary key, app_id text not null, user_id text,
      shape text not null, trigger text not null, input_hash text not null,
      app_prefix_hash text not null, user_block_hash text, prefix_tokens_est integer not null,
      model text not null, started_at integer not null, parent_run_id text, config_hash text,
      status text, reason text, output text, ended_at integer, wire_bytes text);
    create table steps (run_id text not null, step integer not null, model text not null,
      tokens_in integer not null, tokens_out integer not null, cache_read_tokens integer not null,
      cache_write_tokens integer not null, cost_micro_usd integer not null, ttft_ms integer,
      duration_ms integer not null, finish_reason text, text text, text_hash text,
      primary key (run_id, step));
    create table tool_intents (run_id text not null, step integer not null, call_id text not null,
      tool text not null, args text not null, args_hash text not null, idempotency_key text not null,
      created_at integer not null, primary key (run_id, idempotency_key));
    create table tool_results (run_id text not null, step integer not null, call_id text not null,
      tool text not null, ok integer not null, output text, error text, idempotency_key text not null,
      duration_ms integer not null, created_at integer not null, reconciled integer not null default 0,
      primary key (run_id, idempotency_key));
    create table events (run_id text not null, seq integer not null, type text not null,
      body text not null, at integer not null, primary key (run_id, seq));
    insert into runs (run_id, app_id, shape, trigger, input_hash, app_prefix_hash,
      prefix_tokens_est, model, started_at, status)
      values ('old-run','app','converse','user','i','p',1,'m',1,'ok');
    insert into steps (run_id, step, model, tokens_in, tokens_out, cache_read_tokens,
      cache_write_tokens, cost_micro_usd, ttft_ms, duration_ms, finish_reason, text)
      values ('old-run',0,'m',10,20,0,0,5,12,30,'stop','hello');
    pragma user_version = 1;
  `);
  raw.close();

  const store = sqliteStore({ path });
  const record = await store.getRun("old-run");
  assert.equal(record?.steps[0]?.text, "hello", "yesterday's row still reads");
  assert.equal(record?.steps[0]?.providerCostMicroUsd, undefined, "an old row has no receipt, and that is not zero");

  await store.putStep({
    runId: "old-run",
    step: 1,
    model: "m",
    tokensIn: 1,
    tokensOut: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicroUsd: 1,
    providerCostMicroUsd: 99,
    ttftMs: 1,
    durationMs: 1,
    finishReason: "stop",
  });
  const after = await store.getRun("old-run");
  assert.equal(after?.steps[1]?.providerCostMicroUsd, 99, "the upgraded file takes new writes");
  store.close?.();
  await rm(dir, { recursive: true, force: true });
});

test("a journal from a newer version is refused, not read halfway", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "leftspin-v9-"));
  const path = join(dir, "journal.db");
  const raw = new DatabaseSync(path);
  raw.exec("create table runs (run_id text primary key); pragma user_version = 9;");
  raw.close();
  assert.throws(() => sqliteStore({ path }), /newer version/);
  await rm(dir, { recursive: true, force: true });
});

test("a run records the version that wrote it", async () => {
  await withStore(async (store) => {
    await store.createRun({
      runId: "run-v",
      appId: "app",
      shape: "converse",
      trigger: "user",
      inputHash: "i",
      appPrefixHash: "p",
      userBlockHash: null,
      prefixTokensEst: 1,
      model: "m",
      startedAt: 1,
      harnessVersion: "0.2.0",
    });
    const record = await store.getRun("run-v");
    // The question after an upgrade: "was this run written by the old build?"
    assert.equal(record?.init.harnessVersion, "0.2.0");
  });
});
