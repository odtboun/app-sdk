import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineAppContext } from "../src/context/appcontext.ts";
import { createHarness } from "../src/loop/harness.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";
import { sqliteStore } from "../src/store/sqlite.ts";
import { idempotencyKey } from "../src/loop/tools.ts";
import type { Tool, ToolMode } from "../src/types.ts";

/**
 * Real crashes, real process death.
 *
 * The in-process tests in `harness.test.ts` can seed a journal into the state a
 * crash leaves behind, but only a child process that actually dies proves the
 * write ordering: an intent committed to disk before the side effect, and a
 * result that is simply not there.
 */

const RUNNER = fileURLToPath(new URL("./fixtures/crash-runner.ts", import.meta.url));

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-crash-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function crash(dir: string, crashPoint: "before" | "after", mode: ToolMode): { status: number | null; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [RUNNER, join(dir, "journal.db"), join(dir, "counter.txt"), crashPoint, mode],
    { encoding: "utf8" },
  );
  return { status: result.status, stderr: result.stderr };
}

async function effects(dir: string): Promise<number> {
  try {
    return (await readFile(join(dir, "counter.txt"), "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function resume(
  dir: string,
  mode: ToolMode,
  crashPoint: "before" | "after",
): Promise<{ status: string; reason?: string | undefined; effects: number }> {
  const tool: Tool = {
    name: "charge",
    description: "Moves money. The effect that must not happen twice.",
    mode,
    schema: {
      type: "object",
      properties: { amount: { type: "integer" } },
      required: ["amount"],
      additionalProperties: false,
    },
    async run() {
      const current = await effects(dir);
      await writeFile(join(dir, "counter.txt"), `${"effect\n".repeat(current + 1)}`);
      return { charged: true };
    },
    ...(mode === "reconcilable"
      ? { reconcile: async () => ((await effects(dir)) > 0 ? { charged: true, via: "ledger" } : undefined) }
      : {}),
  };

  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "crash test app: move money exactly once" }),
    // The model is asked again on resume — that is unavoidable and harmless.
    // What must not repeat is the side effect, and the journal decides that.
    provider: scriptedProvider([
      { toolCalls: [{ name: "charge", args: { amount: 10 } }] },
      { text: "done" },
    ]),
    store: sqliteStore({ path: join(dir, "journal.db") }),
    tools: [tool],
    limits: { maxSteps: 4 },
  });
  const result = await harness.run({ input: "charge 10", runId: "crash-child" });
  harness.close?.();
  void crashPoint;
  return { status: result.status, reason: result.reason, effects: await effects(dir) };
}

test("crash before the effect: resume executes it exactly once", async () => {
  await withDir(async (dir) => {
    const child = crash(dir, "before", "idempotent");
    assert.equal(child.status, 9, `child should die in the tool; stderr: ${child.stderr}`);
    assert.equal(await effects(dir), 0, "nothing happened before the crash");

    const resumed = await resume(dir, "idempotent", "before");
    assert.equal(resumed.status, "ok");
    assert.equal(resumed.effects, 1, "the effect lands exactly once");
  });
});

test("crash after an idempotent effect: the re-execution is safe and counted", async () => {
  await withDir(async (dir) => {
    const child = crash(dir, "after", "idempotent");
    assert.equal(child.status, 9);
    assert.equal(await effects(dir), 1, "the effect landed before the crash");

    const resumed = await resume(dir, "idempotent", "after");
    assert.equal(resumed.status, "ok");
    // This is the honest answer: an idempotent tool is re-run, and "idempotent"
    // is the app's promise that a second call is harmless.
    assert.equal(resumed.effects, 2);
  });
});

test("crash after a reconcilable effect: reconcile replaces the re-execution", async () => {
  await withDir(async (dir) => {
    const child = crash(dir, "after", "reconcilable");
    assert.equal(child.status, 9);
    assert.equal(await effects(dir), 1);

    const resumed = await resume(dir, "reconcilable", "after");
    assert.equal(resumed.status, "ok");
    assert.equal(resumed.effects, 1, "the effect must not run twice");
  });
});

test("crash after an unreconcilable effect: the run refuses rather than double-charging", async () => {
  await withDir(async (dir) => {
    const child = crash(dir, "after", "unreconcilable");
    assert.equal(child.status, 9);
    assert.equal(await effects(dir), 1);

    const resumed = await resume(dir, "unreconcilable", "after");
    assert.equal(resumed.status, "error");
    assert.equal(resumed.reason, "tool_indeterminate");
    assert.equal(resumed.effects, 1, "refusing is the whole point");
  });
});

test("the journal survives the crash with the intent committed", async () => {
  await withDir(async (dir) => {
    crash(dir, "after", "reconcilable");
    const store = sqliteStore({ path: join(dir, "journal.db") });
    const record = await store.getRun("crash-child");
    store.close?.();

    assert.ok(record !== null);
    assert.equal(record.status, null, "the run never reached a terminal status");
    assert.equal(record.intents.length, 1, "the intent was committed before the effect");
    assert.equal(record.results.length, 0, "the result was never committed");
    assert.match(record.intents[0]?.idempotencyKey ?? "", /^[0-9a-f]{64}$/);
  });
});

test("an intent with no step record is reconciled before the model is asked anything", async () => {
  // The window `examples/crash-resume/` demonstrates, as an assertion: the process
  // journaled the call, the effect landed, and the turn was never written. Before this
  // was fixed, resume started at step 0 as if nothing had happened — the run finished
  // "ok" with a dangling intent and no record of the money.
  const store = memoryStore();
  const runId = "run-orphan";
  const args = { amount: 42 };
  const key = idempotencyKey(runId, 0, "charge", args);
  await store.createRun({
    runId,
    appId: "local",
    shape: "converse",
    trigger: "user",
    inputHash: "h",
    appPrefixHash: "p",
    userBlockHash: null,
    prefixTokensEst: 0,
    model: "mock",
    startedAt: Date.now(),
  });
  await store.putIntent({ runId, step: 0, callId: "call_0", tool: "charge", args, argsHash: "h", idempotencyKey: key, createdAt: Date.now() });

  let executions = 0;
  let reconciles = 0;
  const charge: Tool = {
    name: "charge",
    description: "Charge the card once",
    schema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"], additionalProperties: false },
    mode: "reconcilable",
    async run() {
      executions += 1;
      return { charged: true };
    },
    async reconcile(k: string) {
      reconciles += 1;
      assert.equal(k, key);
      return { charged: true, reconciled: true };
    },
  };

  const harness = await createHarness({
    context: {
      dir: "mem", source: "programmatic", systemPrompt: "checkout", toolDecls: [], toolModes: {},
      policy: {}, examples: "", model: {}, playbooks: new Map(), evals: [], configHash: "t",
    },
    provider: scriptedProvider([{ text: "Charged." }]),
    tools: [charge],
    store,
  });

  const result = await harness.run({ input: "buy the kettle", runId });
  assert.equal(result.status, "ok");
  assert.equal(reconciles, 1, "the tool was asked whether it already ran");
  assert.equal(executions, 0, "and was not run a second time");
  const journal = await store.getRun(runId);
  assert.equal(journal?.results.length, 1, "the recovered result is in the journal, not just in memory");
  assert.equal(journal?.results[0]?.idempotencyKey, key);
  assert.ok(result.events.some((e) => e.t === "tool.result" && e.replayed === true));
});
