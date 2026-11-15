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
