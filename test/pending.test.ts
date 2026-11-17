import assert from "node:assert/strict";
import test from "node:test";

import { defineAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { ModelBinding } from "../src/media/bindings.ts";

/**
 * Submit-and-return: a media job is minutes, an HTTP request is not.
 *
 * The journal holds the vendor's job handle, so the continuation does not need the
 * process that submitted it — which is what makes this deployable on a serverless
 * runtime instead of holding a socket open for five minutes.
 */

const BINDING: ModelBinding = {
  capability: "video",
  provider: "fal-ai",
  model: "fal-ai/kling-video",
  transport: "queue",
  auth: { header: "", scheme: "", env: "" },
  fields: { prompt: "prompt", duration: "duration" },
  result_paths: ["video.url"],
  unit: "second",
  price_micros_per_unit: 400_000,
} as ModelBinding;

const SYNC_BINDING: ModelBinding = { ...BINDING, transport: "sync" } as ModelBinding;

const BYTES = new Uint8Array([0, 0, 0, 1, 2, 3]);

function vendor(options: { doneAfterPolls?: number } = {}): { fetch: typeof fetch; posts: () => number; polls: () => number } {
  let posts = 0;
  let polls = 0;
  const doneAfter = options.doneAfterPolls ?? 2;
  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") {
      posts += 1;
      return new Response(JSON.stringify({ request_id: "req_1" }), { status: 200 });
    }
    if (url.endsWith("/status")) {
      polls += 1;
      return new Response(JSON.stringify({ status: polls >= doneAfter ? "COMPLETED" : "IN_PROGRESS" }), { status: 200 });
    }
    if (url.endsWith("/requests/req_1")) {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
    }
    return new Response(BYTES, { status: 200, headers: { "content-type": "video/mp4" } });
  }) as unknown as typeof fetch;
  return { fetch: impl, posts: () => posts, polls: () => polls };
}

async function harnessOn(store: ReturnType<typeof memoryStore>, fetchImpl: typeof fetch, binding: ModelBinding = BINDING) {
  return createHarness({
    context: defineAppContext({ systemPrompt: "media app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store,
    mediaBindings: [binding],
    mediaFetch: fetchImpl,
    poll: { intervalMs: 10, backoff: 1, maxWaitMs: 5_000 },
  });
}

test("wait: false submits, journals the handle, and returns at once", async () => {
  const store = memoryStore();
  const global = vendor();
  const harness = await harnessOn(store, global.fetch);

  const submitted = await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, wait: false, runId: "run_s1" });

  assert.equal(submitted?.status, "pending");
  assert.equal(submitted?.job?.statusUrl, "https://queue.fal.run/fal-ai/kling-video/requests/req_1/status");
  assert.equal(global.posts(), 1, "one submit");
  assert.equal(global.polls(), 0, "and not a single poll: nothing is waiting");

  const view = await harness.runStatus?.("run_s1");
  assert.equal(view?.status, "pending");
  assert.equal(view?.job?.responseUrl, "https://queue.fal.run/fal-ai/kling-video/requests/req_1");
  assert.ok((view?.ageMs ?? -1) >= 0);

  const list = await harness.pending?.();
  assert.equal(list?.length, 1);
  assert.equal(list?.[0]?.runId, "run_s1");
  harness.close?.();
});

test("a different harness continues the job from the journal: one submit, one charge", async () => {
  const store = memoryStore();
  const global = vendor({ doneAfterPolls: 1 });
  const first = await harnessOn(store, global.fetch);
  await first.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, wait: false, runId: "run_s2" });
  first.close?.();

  // A different process: same journal, no memory of the submit.
  const second = await harnessOn(store, global.fetch);
  const finished = await second.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_s2" });

  assert.equal(finished?.status ?? "ok", "ok");
  assert.equal(finished?.url, "https://cdn.example/out.mp4");
  assert.equal(finished?.costMicros, 2_000_000, "5 s × 400,000 µ$/s");
  assert.equal(global.posts(), 1, "the second call resumed, it did not re-submit");

  const view = await second.runStatus?.("run_s2");
  assert.equal(view?.status, "ok");
  assert.equal(view?.result?.url, "https://cdn.example/out.mp4");
  assert.equal((await second.pending?.())?.length, 0, "nothing is pending any more");
  assert.equal((await store.getRun("run_s2"))?.status, "ok");
  second.close?.();
});

test("a third call is a replay: the journal already has the answer", async () => {
  const store = memoryStore();
  const global = vendor({ doneAfterPolls: 1 });
  const harness = await harnessOn(store, global.fetch);
  await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, wait: false, runId: "run_s3" });
  await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_s3" });
  const pollsAfter = global.polls();
  const replayed = await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_s3" });
  assert.equal(replayed?.replayed, true);
  assert.equal(global.polls(), pollsAfter, "no polling after the answer is journaled");
  harness.close?.();
});

test("submit-and-return on a sync binding is refused, naming the transport", async () => {
  const store = memoryStore();
  const harness = await harnessOn(store, vendor().fetch, SYNC_BINDING);
  await assert.rejects(
    harness.invoke?.("video", { prompt: "x", wait: false, runId: "run_s4" }) ?? Promise.resolve(),
    (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && /'sync' transport/.test(e.message),
  );
  harness.close?.();
});

test("a run that was never submitted has no status to report", async () => {
  const harness = await harnessOn(memoryStore(), vendor().fetch);
  const view = await harness.runStatus?.("nope");
  assert.equal(view?.status, "missing");
  harness.close?.();
});
