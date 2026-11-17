import assert from "node:assert/strict";
import test from "node:test";

import { defineAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import type { ModelBinding } from "../src/media/bindings.ts";
import { memoryBlobStore } from "../src/media/blobs.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";

/**
 * `invokeAll`: the only place a media app gets the lever a token app gets.
 *
 * A gallery is "one prompt, four images". Four independent invokes are four runs, four
 * ceilings, and no single row that answers "what did this gallery cost".
 */

const IMAGE_BINDING: ModelBinding = {
  capability: "image",
  provider: "acme",
  model: "acme/flux",
  transport: "sync",
  auth: { header: "", scheme: "", env: "" },
  fields: { prompt: "prompt", image_url: { name: "image_urls", array: true } },
  result_paths: ["images.0.url"],
  unit: "image",
  price_micros_per_unit: 40_000,
} as ModelBinding;

function gallery(options: { failOn?: number } = {}): { fetch: typeof fetch; calls: () => number; bodies: Array<Record<string, unknown>> } {
  let calls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") {
      const index = calls;
      calls += 1;
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (options.failOn === index) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify({ images: [{ url: `https://cdn.example/${String(index)}.png` }] }), { status: 200 });
    }
    void url;
    return new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls: () => calls, bodies };
}

async function harnessOn(store: ReturnType<typeof memoryStore>, fetchImpl: typeof fetch) {
  return createHarness({
    context: defineAppContext({ systemPrompt: "gallery app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store,
    blobs: memoryBlobStore(),
    mediaBindings: [IMAGE_BINDING],
    mediaFetch: fetchImpl,
  });
}

test("four images are one run with four journaled steps, and one total", async () => {
  const store = memoryStore();
  const vendor = gallery();
  const harness = await harnessOn(store, vendor.fetch);

  const result = await harness.invokeAll?.("image", { prompt: "a red kettle", count: 4, concurrency: 2 });

  assert.equal(result?.succeeded, 4);
  assert.equal(result?.failed, 0);
  assert.equal(result?.totalCostMicros, 160_000, "4 × 40,000 µ$");
  assert.equal(vendor.calls(), 4);
  assert.deepEqual(vendor.bodies.map((body) => body["prompt"]), ["a red kettle", "a red kettle", "a red kettle", "a red kettle"]);

  const record = await store.getRun(String(result?.runId));
  assert.equal(record?.status, "ok");
  assert.equal(record?.results.length, 4, "one row per image, not one for the gallery");
  const steps = record?.intents.map((intent) => intent.step).sort((a, b) => b - a);
  assert.deepEqual(steps, [-2, -3, -4, -5], "each item its own step, below the model range");
  harness.close?.();
});

test("the concurrency cap is respected", async () => {
  const store = memoryStore();
  let inFlight = 0;
  let peak = 0;
  const impl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/x.png" }] }), { status: 200 });
    }
    return new Response(new Uint8Array([1]), { status: 200 });
  }) as unknown as typeof fetch;
  const harness = await harnessOn(store, impl);
  await harness.invokeAll?.("image", { prompt: "x", count: 6, concurrency: 2 });
  assert.equal(peak, 2, "two at a time, as asked");
  harness.close?.();
});

test("a gallery is refused as a whole when the total is over the ceiling", async () => {
  const store = memoryStore();
  const vendor = gallery();
  const harness = await harnessOn(store, vendor.fetch);
  await assert.rejects(
    harness.invokeAll?.("image", { prompt: "x", count: 4, budget: { maxCostUsd: 0.1 } }) ?? Promise.resolve(),
    (e: unknown) => isHarnessError(e) && e.code === "budget_exceeded" && /\$0\.1600/.test(e.message),
  );
  assert.equal(vendor.calls(), 0, "no item ran");
  harness.close?.();
});

test("one failed item fails the run, and the others are still journaled", async () => {
  const store = memoryStore();
  const vendor = gallery({ failOn: 1 });
  const harness = await harnessOn(store, vendor.fetch);

  const result = await harness.invokeAll?.("image", { prompt: "x", count: 3, concurrency: 1 });
  assert.equal(result?.succeeded, 2);
  assert.equal(result?.failed, 1);
  const record = await store.getRun(String(result?.runId));
  assert.equal(record?.status, "error");
  assert.equal(record?.reason, "media_partial", "two of three landed: a partial, not a success");
  assert.equal(record?.results.filter((row) => row.ok).length, 2);
  assert.equal(result?.totalCostMicros, 80_000, "only what was produced is billed");
  harness.close?.();
});

test("a retry replays the items that finished and pays only for the rest", async () => {
  const store = memoryStore();
  let attempts = 0;
  const impl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      attempts += 1;
      // The second item fails once, then succeeds.
      if (attempts === 2) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/x.png" }] }), { status: 200 });
    }
    return new Response(new Uint8Array([1]), { status: 200 });
  }) as unknown as typeof fetch;
  const harness = await harnessOn(store, impl);

  const first = await harness.invokeAll?.("image", { prompt: "x", count: 3, concurrency: 1, runId: "run_all_retry" });
  assert.equal(first?.failed, 1);
  const afterFirst = attempts;

  const second = await harness.invokeAll?.("image", { prompt: "x", count: 3, concurrency: 1, runId: "run_all_retry" });
  assert.equal(second?.succeeded, 3);
  assert.equal(attempts - afterFirst, 1, "one call for the item that failed, two replayed");
  assert.equal(second?.items.filter((item) => item.ok && item.value.replayed).length, 2);
  harness.close?.();
});

test("usage sums by unit, which is how a media quota is written", async () => {
  const store = memoryStore();
  const vendor = gallery();
  const harness = await harnessOn(store, vendor.fetch);

  await harness.invoke?.("image", { prompt: "one", runId: "run_use_1" });
  await harness.invokeAll?.("image", { prompt: "gallery", count: 3, runId: "run_use_2" });
  const usage = await harness.usage?.();

  assert.equal(usage?.runs, 2);
  assert.equal(usage?.units["image"], 4, "one plus three");
  assert.equal(usage?.units["second"], 0, "a unit nobody used is still a row");
  assert.equal(usage?.mediaCostMicros, 160_000);
  assert.equal(usage?.costMicros, 160_000);

  const onlySecond = await harness.usage?.({ since: Date.now() + 1_000 });
  assert.equal(onlySecond?.runs, 0, "a window with nothing in it");
  harness.close?.();
});
