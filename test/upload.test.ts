import assert from "node:assert/strict";
import test from "node:test";

import { defineAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import { memoryBlobStore } from "../src/media/blobs.ts";
import { falStorage } from "../src/media/falstorage.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { Attachment, Uploader } from "../src/types.ts";

/**
 * Bytes → URL. A phone's photo has no public URL, so without this every media
 * integration writes the same 100 lines: initiate, presigned PUT, content type, retry.
 * fal's legacy one-step upload 404s, so this is the two-step flow.
 */

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const REFERENCE: Attachment = { id: "att_ref", modality: "image", mime: "image/png", name: "reference.png" };

test("falStorage does initiate then a presigned PUT, and returns the file url", async () => {
  const calls: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? "GET", body: init?.body, headers });
    if (url.endsWith("/storage/upload/initiate")) {
      return new Response(JSON.stringify({ upload_url: "https://v3-uploads.example/files/abc?signature=x", file_url: "https://v3.fal.media/files/abc/reference.png" }), { status: 200 });
    }
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;

  const storage = falStorage({ apiKey: "key-123", fetch: fetchImpl });
  const file = await storage.upload(REFERENCE, PNG);

  assert.equal(file.url, "https://v3.fal.media/files/abc/reference.png");
  assert.equal(calls.length, 2);
  const [initiate, put] = calls;
  assert.equal(initiate?.url, "https://rest.alpha.fal.ai/storage/upload/initiate");
  assert.equal(initiate?.headers["authorization"], "Key key-123");
  assert.deepEqual(JSON.parse(String(initiate?.body)), { content_type: "image/png", file_name: "reference.png" });
  // The presigned PUT carries the content type and no key: it is signed already.
  assert.equal(put?.method, "PUT");
  assert.equal(put?.headers["content-type"], "image/png");
  assert.equal(put?.headers["authorization"], undefined);
  assert.deepEqual(new Uint8Array(put?.body as Uint8Array), PNG);
});

test("a missing fal key refuses before uploading", async () => {
  const storage = falStorage({ env: {}, fetch: (async () => new Response("{}")) as unknown as typeof fetch });
  await assert.rejects(
    storage.upload(REFERENCE, PNG),
    (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && /FAL_KEY/.test(e.message),
  );
});

test("an initiate response without the two urls names the endpoint", async () => {
  const storage = falStorage({
    apiKey: "k",
    fetch: (async () => new Response(JSON.stringify({ detail: "nope" }), { status: 200 })) as unknown as typeof fetch,
  });
  await assert.rejects(storage.upload(REFERENCE, PNG), /upload_url\/file_url/);
});

test("one reference sent to two models is uploaded once", async () => {
  // The memoisation that matters: an `invokeAll` gallery sends the same reference to
  // four models, and four uploads of a 7 MB photo is not a detail.
  let uploads = 0;
  const upload: Uploader = async (attachment) => {
    uploads += 1;
    return `https://cdn.example/${attachment.id}.png`;
  };
  const bodies: Array<Record<string, unknown>> = [];
  const binding = {
    capability: "image" as const,
    provider: "acme",
    model: "acme/edit",
    transport: "sync" as const,
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt", image_url: "image_url" },
    result_paths: ["images.0.url"],
    unit: "image" as const,
    price_micros_per_unit: 40_000,
  };
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/out.png" }] }), { status: 200 });
    }
    // The result bytes, fetched because a binding call downloads by default.
    assert.equal(url, "https://cdn.example/out.png");
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;

  const blobs = memoryBlobStore();
  await blobs.put?.(REFERENCE.id, PNG);
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "upload app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    blobs,
    upload,
    mediaBindings: [binding],
    mediaFetch: fetchImpl,
  });

  const a = await harness.invoke?.("image", { prompt: "make it blue", attachment: REFERENCE, runId: "run_up_1" });
  const b = await harness.invoke?.("image", { prompt: "make it red", attachment: REFERENCE, runId: "run_up_2" });

  assert.equal(uploads, 1, "one upload, two calls");
  assert.equal(bodies[0]?.["image_url"], "https://cdn.example/att_ref.png");
  assert.equal(bodies[1]?.["image_url"], "https://cdn.example/att_ref.png");
  assert.ok(a?.artifactId !== undefined && b?.artifactId !== undefined, "bytes stored under an artifact id");
  assert.notEqual(a?.artifactId, b?.artifactId, "two runs, two artifacts — the key includes the run");
});

test("without an uploader, local bytes fail closed and say what to pass", async () => {
  const binding = {
    capability: "image" as const,
    provider: "acme",
    model: "acme/edit",
    transport: "sync" as const,
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt", image_url: "image_url" },
    result_paths: ["images.0.url"],
    unit: "image" as const,
    price_micros_per_unit: 40_000,
  };
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "upload app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    mediaBindings: [binding],
    mediaFetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
  });
  await assert.rejects(
    harness.invoke?.("image", { prompt: "x", attachment: REFERENCE, runId: "run_up_3" }) ?? Promise.resolve(),
    (e: unknown) => isHarnessError(e) && e.code === "media_invalid" && /getUrl|upload/.test(e.message),
  );
  harness.close?.();
});

test("an artifact from an earlier call chains into the next one", async () => {
  // Image → image: the reference is an id we already stored, not a url the caller has
  // to hand back. The hook gets the bytes from the blob store (or the journal, for a
  // lazy artifact) and the vendor gets a url.
  const bindings = [
    {
      capability: "image" as const, provider: "acme", model: "acme/t2i", transport: "sync" as const,
      auth: { header: "", scheme: "", env: "" }, fields: { prompt: "prompt" },
      result_paths: ["images.0.url"], unit: "image" as const, price_micros_per_unit: 40_000,
    },
    {
      capability: "image" as const, provider: "acme", model: "acme/i2i", transport: "sync" as const,
      auth: { header: "", scheme: "", env: "" },
      fields: { prompt: "prompt", image_url: "image_url" },
      result_paths: ["images.0.url"], unit: "image" as const, price_micros_per_unit: 40_000,
    },
  ];
  let uploaded: Uint8Array | undefined;
  const upload: Uploader = async (_attachment, bytes) => {
    uploaded = bytes;
    return "https://cdn.example/uploaded.png";
  };
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/out.png" }] }), { status: 200 });
    }
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;

  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "chain app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    blobs: memoryBlobStore(),
    upload,
    mediaBindings: bindings,
    mediaFetch: fetchImpl,
  });

  const first = await harness.invoke?.("image", { prompt: "a kettle", binding: bindings[0], runId: "chain_1" });
  assert.ok(first?.artifactId !== undefined, "the first call stored bytes under an id");
  const second = await harness.invoke?.("image", {
    prompt: "the same kettle at dusk",
    binding: bindings[1],
    attachment: { id: String(first?.artifactId), modality: "image", mime: "image/png" },
    runId: "chain_2",
  });

  assert.equal(second?.status ?? "ok", "ok");
  assert.deepEqual(uploaded, PNG, "the hook was handed the first call's bytes");
  assert.equal(bodies[1]?.["image_url"], "https://cdn.example/uploaded.png");
  harness.close?.();
});

test("a hook with nothing to upload says so, instead of telling you to configure one", async () => {
  const binding = {
    capability: "image" as const, provider: "acme", model: "acme/i2i", transport: "sync" as const,
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt", image_url: "image_url" },
    result_paths: ["images.0.url"], unit: "image" as const, price_micros_per_unit: 40_000,
  };
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "chain app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    upload: async () => undefined,
    mediaBindings: [binding],
    mediaFetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
  });
  await assert.rejects(
    harness.invoke?.("image", {
      prompt: "x",
      attachment: { id: "att_unknown", modality: "image", mime: "image/png" },
      runId: "chain_3",
    }) ?? Promise.resolve(),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_invalid" &&
      /an upload hook is configured, but the blob store has no bytes/.test(e.message),
  );
  harness.close?.();
});

test("a lazy artifact's download goes through the same retry and naming as any other hop", async () => {
  // Found live: `blob()` fetched with a bare `fetch`, so a connect timeout there surfaced as
  // `media_provider_error: fetch failed` with an empty detail — no hop, no cause, no retry.
  const binding = {
    capability: "image" as const, provider: "acme", model: "acme/t2i", transport: "sync" as const,
    auth: { header: "", scheme: "", env: "" }, fields: { prompt: "prompt" },
    result_paths: ["images.0.url"], unit: "image" as const, price_micros_per_unit: 40_000,
  };
  let downloads = 0;
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/a.png" }] }), { status: 200 });
    }
    downloads += 1;
    if (downloads <= 2) {
      const e = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
      e.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
      throw e;
    }
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;

  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "lazy app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    download: "lazy",
    mediaBindings: [binding],
    mediaFetch: fetchImpl,
  });

  const lazy = await harness.invoke?.("image", { prompt: "x", runId: "lazy_1" });
  assert.equal(downloads, 0, "lazy copied nothing at invoke time");
  const bytes = await harness.blob?.(String(lazy?.artifactId));
  assert.deepEqual(bytes, PNG, "two connect failures, then the bytes");
  assert.equal(downloads, 3);
  harness.close?.();
});
