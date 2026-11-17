import assert from "node:assert/strict";
import test from "node:test";

import { defineAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import { memoryBlobStore } from "../src/media/blobs.ts";
import {
  assertBinding,
  billedQuantity,
  bindingBody,
  bindingCostMicros,
  firstResultPath,
  getPath,
  invokeBinding,
  mergeBindings,
  summarizeBindings,
  type BindingDeps,
  DEFAULT_POLL_MAX_WAIT_MS,
  type ModelBinding,
} from "../src/media/bindings.ts";
import { DEFAULT_VIDEO_GENERATION_BINDING, DEFAULT_VIDEO_UNDERSTANDING_BINDING } from "../src/media/fal.ts";
import { mockBindingFetch, mockBindings, mockMediaProvider } from "../src/media/mock.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { memoryStore } from "../src/store/memory.ts";
import type { Attachment } from "../src/types.ts";

/**
 * One executor and a table — `docs/MODEL_BINDINGS.md`.
 *
 * The claims, in the order the document makes them:
 *
 *   - a request body is a function of `fields`, and an absent field means the key
 *     is *omitted*, never an empty string;
 *   - the vendor is data: a made-up vendor with different field names, a
 *     different result path and a different price runs through the same executor
 *     with no code change (that is the test below called "no code");
 *   - `result_paths` is ordered, and both transports (sync, queue) are one
 *     function with an injected `fetch`;
 *   - money is `unit × price` in integer micro-dollars;
 *   - a binary input with no reachable URL fails **before** the first fetch;
 *   - `harness.invoke` is one journaled step, so a resume replays the artifact.
 */

const CLIP: Attachment = {
  id: "att_clip1",
  modality: "video",
  mime: "video/mp4",
  name: "clip.mp4",
  duration_ms: 3_000,
  url: "https://cdn.example/clip.mp4",
};

const STILL: Attachment = {
  id: "att_still1",
  modality: "image",
  mime: "image/png",
  name: "still.png",
  url: "https://cdn.example/still.png",
};

const AUDIO: Attachment = {
  id: "att_audio1",
  modality: "audio",
  mime: "audio/wav",
  name: "note.wav",
  duration_ms: 90_000,
  url: "https://cdn.example/note.wav",
};

interface Call {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

/** A fake vendor: a queue that answers COMPLETED immediately, or a sync endpoint. */
function vendor(
  responses: { submit?: Record<string, unknown>; poll?: Record<string, unknown>; result?: Record<string, unknown> } = {},
  options: { queue?: boolean } = {},
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
    const method = init?.method ?? "GET";
    if (url.endsWith("/status")) {
      return new Response(JSON.stringify(responses.poll ?? { status: "COMPLETED" }), { status: 200 });
    }
    if (url.endsWith("/response")) {
      return new Response(JSON.stringify(responses.result ?? {}), { status: 200 });
    }
    calls.push({
      url,
      method,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      headers,
    });
    if (options.queue === false) {
      return new Response(JSON.stringify(responses.submit ?? {}), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        status_url: "https://queue.example/status",
        response_url: "https://queue.example/response",
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function deps(fetchImpl: typeof fetch, extra: Partial<BindingDeps> = {}): BindingDeps {
  return { fetch: fetchImpl, env: { FAL_KEY: "test-key" }, ...extra };
}

// ---------------------------------------------------------------------------
// §2 / §3 The body is a function of `fields`
// ---------------------------------------------------------------------------

test("the documented Fal bodies come out of the bindings, key for key", () => {
  // fal-ai/video-understanding: `{video_url, prompt, detailed_analysis?}`
  const plain = bindingBody(DEFAULT_VIDEO_UNDERSTANDING_BINDING, { prompt: "what happens?", attachment: CLIP });
  assert.deepEqual(plain, { prompt: "what happens?", video_url: "https://cdn.example/clip.mp4" });
  assert.deepEqual(Object.keys(plain), ["prompt", "video_url"], "no empty key, no extra key");

  const detailed = bindingBody(DEFAULT_VIDEO_UNDERSTANDING_BINDING, {
    prompt: "what happens?",
    attachment: CLIP,
    params: { detailed: true },
  });
  assert.deepEqual(detailed, {
    prompt: "what happens?",
    video_url: "https://cdn.example/clip.mp4",
    detailed_analysis: true,
  });
  // `detailed: false` is the absence of the field, not a false value.
  assert.deepEqual(
    bindingBody(DEFAULT_VIDEO_UNDERSTANDING_BINDING, { prompt: "q", attachment: CLIP, params: { detailed: false } }),
    { prompt: "q", video_url: "https://cdn.example/clip.mp4" },
  );

  // Kling / Wan: video-to-video sends `{prompt, video_url}`, and nothing else.
  assert.deepEqual(bindingBody(DEFAULT_VIDEO_GENERATION_BINDING, { prompt: "make it night", attachment: CLIP }), {
    prompt: "make it night",
    video_url: "https://cdn.example/clip.mp4",
  });
  // image-to-video sends the still, the shape and the length (Fal documents a string).
  assert.deepEqual(
    bindingBody(DEFAULT_VIDEO_GENERATION_BINDING, {
      prompt: "let it move",
      attachment: STILL,
      params: { aspect: "9:16", duration: "5" },
    }),
    { prompt: "let it move", image_url: "https://cdn.example/still.png", duration: "5", aspect_ratio: "9:16" },
  );
});

test("a vendor with different field names is a table entry, not code (no code)", async () => {
  // Nothing in src/ knows this model, its field names, its result path or its unit.
  const madeUp: ModelBinding = {
    capability: "video_understanding",
    provider: "acme",
    model: "acme/vision-7b",
    endpoint: "https://api.acme.example/v7/describe",
    transport: "sync",
    auth: { header: "x-api-key", scheme: "", env: "ACME_KEY" },
    fields: {
      prompt: "instruction",
      video_url: "media.clip",
      detailed: "mode.detailed",
      extras: { model_version: "2026-01", stream: false },
    },
    result_paths: ["candidates.0.content.text"],
    unit: "minute",
    price_micros_per_unit: 12_000,
  };

  const { fetchImpl, calls } = vendor({ submit: { candidates: [{ content: { text: "a cat crosses the frame" } }] } }, { queue: false });
  const outcome = await invokeBinding(
    madeUp,
    { prompt: "describe it", attachment: CLIP, params: { detailed: true } },
    deps(fetchImpl, { env: { ACME_KEY: "acme-secret" } }),
  );

  assert.equal(calls[0]?.url, "https://api.acme.example/v7/describe", "the endpoint is the binding's");
  assert.equal(calls[0]?.method, "POST");
  assert.deepEqual(calls[0]?.body, {
    instruction: "describe it",
    "media.clip": "https://cdn.example/clip.mp4",
    "mode.detailed": true,
    model_version: "2026-01",
    stream: false,
  });
  assert.equal(calls[0]?.headers["x-api-key"], "acme-secret", "a bare scheme sends the key alone");
  assert.equal(outcome.text, "a cat crosses the frame", "a dotted path with an array index");
  assert.equal(outcome.path, "candidates.0.content.text");
  assert.equal(outcome.unit, "minute");
  assert.equal(outcome.quantity, 0.05, "3 s of video is 3/60 of a minute");
  assert.equal(outcome.costMicros, 600, "0.05 × 12,000 µ$/minute");
});

test("a binding that cannot be executed is rejected at load, naming the fix", () => {
  const base = DEFAULT_VIDEO_UNDERSTANDING_BINDING;
  const cases: Array<[Partial<ModelBinding>, RegExp]> = [
    [{ transport: "websocket" as ModelBinding["transport"] }, /expected 'sync' or 'queue'/],
    [{ unit: "token" as ModelBinding["unit"] }, /expected one of image, megapixel, second, minute, kchar/],
    [{ price_micros_per_unit: 1.5 }, /non-negative integer/],
    [{ result_paths: [] }, /ordered, non-empty list/],
    [{ endpoint: "/relative/url" }, /not an absolute URL/],
    [{ capability: "stt" as ModelBinding["capability"], fields: { prompt: "text" } }, /must say which request field carries its input/],
    [{ fields: { prompt: "prompt" } }, /must say which request field carries its input/],
    [{ auth: undefined as unknown as ModelBinding["auth"] }, /needs `auth: \{ header, scheme, env \}`/],
  ];
  for (const [patch, expected] of cases) {
    assert.throws(
      () => assertBinding({ ...base, ...patch } as ModelBinding),
      (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && expected.test(e.message),
      `expected ${JSON.stringify(patch)} to fail closed`,
    );
  }
});

// ---------------------------------------------------------------------------
// §4 Result paths, transports, money
// ---------------------------------------------------------------------------

test("result_paths is ordered, and the first path that resolves wins", () => {
  const paths = ["output", "text"];
  assert.deepEqual(firstResultPath({ text: "from text" }, paths), { value: "from text", path: "text" });
  assert.deepEqual(firstResultPath({ output: "from output", text: "from text" }, paths), {
    value: "from output",
    path: "output",
  });
  assert.deepEqual(firstResultPath({ video: { url: "https://cdn/x.mp4" } }, ["video.url"]), {
    value: "https://cdn/x.mp4",
    path: "video.url",
  });
  assert.deepEqual(firstResultPath({ images: [{ url: "https://cdn/x.png" }] }, ["images.0.url"]), {
    value: "https://cdn/x.png",
    path: "images.0.url",
  });
  assert.equal(firstResultPath({ unexpected: 1 }, paths), undefined);
  assert.equal(getPath({ a: [{ b: 1 }] }, "a.0.b"), 1);
  assert.equal(getPath({ a: 1 }, "a.0.b"), undefined, "an index into a scalar is undefined, not a crash");
});

test("sync transport is one POST, and the answer comes from the response", async () => {
  const binding: ModelBinding = {
    ...DEFAULT_VIDEO_UNDERSTANDING_BINDING,
    transport: "sync",
    endpoint: "https://api.example/describe",
    result_paths: ["output"],
  };
  const { fetchImpl, calls } = vendor({ submit: { output: "a train arrives" } }, { queue: false });
  const outcome = await invokeBinding(binding, { prompt: "q", attachment: CLIP }, deps(fetchImpl));

  assert.equal(calls.length, 1, "no poll, no fetch");
  assert.equal(outcome.text, "a train arrives");
  assert.equal(outcome.quantity, 3);
  assert.equal(outcome.costMicros, 6_000, "3 s × 2,000 µ$/s");
});

test("queue transport is submit → poll → fetch, and a request_id is enough", async () => {
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  const seen: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push(url);
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ request_id: "req_42" }), { status: 200 });
    }
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "IN_PROGRESS" }), { status: 200 });
    return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
  }) as unknown as typeof fetch;

  // A status that never completes is a provider error, not a hang — and the deadline
  // is a duration, so the message names the duration and the knob that sets it.
  let clock = 0;
  await assert.rejects(
    invokeBinding(
      binding,
      { prompt: "make it dusk", params: { duration: 4 } },
      deps(fetchImpl, { pollMaxWaitMs: 1_000, sleep: async () => { clock += 400; }, now: () => clock }),
    ),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_provider_error" &&
      /did not finish within \d+ ms \(poll\.maxWaitMs = 1000\)/.test(e.message) &&
      (e.detail["statusUrl"] as string).endsWith("/status"),
  );

  seen.length = 0;
  const completing = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push(url);
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req_42" }), { status: 200 });
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "COMPLETED" }), { status: 200 });
    return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
  }) as unknown as typeof fetch;

  const outcome = await invokeBinding(
    binding,
    { prompt: "make it dusk", params: { duration: 4 } },
    deps(completing, { sleep: async () => undefined }),
  );
  assert.deepEqual(seen, [
    "https://queue.example/kling",
    "https://queue.example/kling/requests/req_42/status",
    "https://queue.example/kling/requests/req_42",
  ]);
  assert.equal(outcome.url, "https://cdn.example/out.mp4");
  assert.equal(outcome.quantity, 4);
  assert.equal(outcome.costMicros, 160_000, "4 s × 40,000 µ$/s");
});

test("cost is unit × price, in integer micro-dollars, and a missing duration is never free", async () => {
  const stt: ModelBinding = {
    capability: "stt",
    provider: "acme",
    model: "acme/stt",
    transport: "sync",
    auth: { header: "", scheme: "", env: "" },
    fields: { audio_url: "audio" },
    result_paths: ["text"],
    unit: "minute",
    price_micros_per_unit: 6_000,
  };
  const { fetchImpl } = vendor({ submit: { text: "hello" } }, { queue: false });
  const ninety = await invokeBinding(stt, { attachment: AUDIO }, deps(fetchImpl));
  assert.equal(ninety.quantity, 1.5);
  assert.equal(ninety.costMicros, 9_000, "90 s × 6,000 µ$/minute");

  const tts: ModelBinding = {
    ...stt,
    capability: "tts",
    fields: { prompt: "text" },
    result_paths: ["audio.url"],
    unit: "kchar",
    price_micros_per_unit: 15_000,
  };
  const spoken = await invokeBinding(tts, { prompt: "x".repeat(2_000) }, deps(vendor({ submit: { audio: { url: "https://cdn/x.wav" } } }, { queue: false }).fetchImpl));
  assert.equal(spoken.quantity, 2);
  assert.equal(spoken.costMicros, 30_000, "2 kchar × 15,000 µ$");

  // A clip with no duration bills MEDIA.md §8's 5 s, and says so.
  const understanding: ModelBinding = { ...stt, capability: "video_understanding", fields: { video_url: "video" }, result_paths: ["output"], unit: "second", price_micros_per_unit: 2_000 };
  const undated = await invokeBinding(
    understanding,
    { prompt: "q", attachment: { ...CLIP, duration_ms: undefined } },
    deps(vendor({ submit: { output: "text" } }, { queue: false }).fetchImpl),
  );
  assert.equal(undated.quantity, 5);
  assert.equal(undated.costMicros, 10_000);
});

// ---------------------------------------------------------------------------
// §3 The guards, before the first fetch
// ---------------------------------------------------------------------------

test("a binary input with no URL fails before any fetch, naming the field", async () => {
  let fetches = 0;
  const guarded = (async () => {
    fetches += 1;
    throw new Error("no fetch may happen for an attachment with no url");
  }) as unknown as typeof fetch;

  await assert.rejects(
    invokeBinding(
      DEFAULT_VIDEO_UNDERSTANDING_BINDING,
      { prompt: "what happens?", attachment: { ...CLIP, url: undefined } },
      deps(guarded),
    ),
    (e: unknown) =>
      isHarnessError(e) && e.code === "media_invalid" && /att_clip1/.test(e.message) && /video_url/.test(e.message),
  );
  assert.equal(fetches, 0, "media_invalid is raised before the first fetch");

  // …and `getUrl` is the documented way to mint one.
  const { fetchImpl, calls } = vendor({ result: { output: "described" } });
  const minted = await invokeBinding(
    DEFAULT_VIDEO_UNDERSTANDING_BINDING,
    { prompt: "q", attachment: { ...CLIP, url: undefined } },
    deps(fetchImpl, { getUrl: (attachment) => `https://rt.example/v1/artifacts/${attachment.id}` }),
  );
  assert.deepEqual(calls[0]?.body, { prompt: "q", video_url: "https://rt.example/v1/artifacts/att_clip1" });
  assert.equal(minted.text, "described");
});

test("the wrong modality, a missing input and a missing key are typed errors before the fetch", async () => {
  let fetches = 0;
  const guarded = (async () => {
    fetches += 1;
    throw new Error("must not fetch");
  }) as unknown as typeof fetch;

  // stt takes audio, not a clip.
  await assert.rejects(
    invokeBinding(
      { ...DEFAULT_VIDEO_UNDERSTANDING_BINDING, capability: "stt", fields: { audio_url: "audio_url" } },
      { attachment: CLIP },
      deps(guarded),
    ),
    (e: unknown) => isHarnessError(e) && e.code === "media_invalid" && /takes audio/.test(e.message),
  );
  // video understanding needs its clip.
  await assert.rejects(
    invokeBinding(DEFAULT_VIDEO_UNDERSTANDING_BINDING, { prompt: "q" }, deps(guarded)),
    (e: unknown) => isHarnessError(e) && e.code === "media_invalid" && /needs a video attachment/.test(e.message),
  );
  // tts takes text, not an attachment.
  await assert.rejects(
    invokeBinding(
      { ...DEFAULT_VIDEO_UNDERSTANDING_BINDING, capability: "tts", fields: { prompt: "text" } },
      { prompt: "hi", attachment: AUDIO },
      deps(guarded),
    ),
    (e: unknown) => isHarnessError(e) && e.code === "media_invalid" && /takes text/.test(e.message),
  );
  // A key the environment does not hold is a config error, not a 401 later.
  await assert.rejects(
    invokeBinding(DEFAULT_VIDEO_UNDERSTANDING_BINDING, { prompt: "q", attachment: CLIP }, { fetch: guarded, env: {} }),
    (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && /FAL_KEY/.test(e.message),
  );
  assert.equal(fetches, 0, "none of the four reached the network");
});

// ---------------------------------------------------------------------------
// §5 One binding call is one journaled step
// ---------------------------------------------------------------------------

test("harness.invoke journals one step: the same run replays the artifact instead of paying twice", async () => {
  const media = mockMediaProvider();
  const store = memoryStore();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "bindings app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store,
    mediaBindings: mockBindings(),
    mediaFetch: mockBindingFetch(media, [CLIP]),
  });
  const invoke = harness.invoke;
  assert.ok(invoke !== undefined, "a local harness always has invoke");

  const request = { prompt: "what happens?", attachment: CLIP, runId: "run_binding_1" };
  const first = await invoke.call(harness, "video_understanding", request);
  const second = await invoke.call(harness, "video_understanding", request);

  assert.equal(media.calls, 1, "the provider ran once, not twice");
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true, "the second call came out of the journal");
  assert.equal(second.text, first.text);
  assert.equal(first.costMicros, 6_000, "3 s × 2,000 µ$/s");
  assert.equal(first.unit, "second");
  assert.equal(second.costMicros, first.costMicros);

  // The journal, read back: one intent before the call, one result after it, at a
  // step no model step can occupy.
  const record = await store.getRun("run_binding_1", { events: true });
  assert.equal(record?.status, "ok");
  assert.equal(record?.intents.length, 1);
  assert.equal(record?.intents[0]?.tool, "model.invoke");
  assert.equal(record?.intents[0]?.step, -2, "out of the model loop, in the journal");
  assert.equal(record?.results.length, 1, "one result, however many times it is asked for");
  const mediaEvent = record?.events?.find((event) => event.t === "media.generated");
  assert.ok(mediaEvent !== undefined && mediaEvent.t === "media.generated");
  assert.equal(mediaEvent.data.costMicroUsd, 6_000);
  assert.equal(mediaEvent.data.modality, "video");
  harness.close?.();
});

test("harness.invoke writes the bytes under the artifact id, and never into the journal", async () => {
  const media = mockMediaProvider();
  const blobs = memoryBlobStore();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "bindings app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    mediaBindings: mockBindings(),
    mediaFetch: mockBindingFetch(media, []),
    blobs,
  });

  const result = await harness.invoke?.("image", { prompt: "a watercolour cat", runId: "run_image_1" });
  assert.ok(result !== undefined);
  assert.match(String(result.artifactId), /^att_[0-9a-f]{12}$/);
  assert.equal(result.mime, "image/png", "the mock produces a real PNG");
  assert.equal(result.costMicros, 3_000, "1 image × 3,000 µ$");

  const stored = await blobs.get(String(result.artifactId));
  assert.ok(stored !== undefined, "the bytes are in the blob store");
  assert.deepEqual([...stored.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "a real PNG signature");
  assert.match(String(result.url), /^mock:\/\/artifact\/att_/, "the vendor's own url is kept as the artifact's address");
  harness.close?.();
});

test("summarizeBindings is GET /v1/models: what works, and why not", () => {
  const bindings = mergeBindings(
    [
      { ...DEFAULT_VIDEO_UNDERSTANDING_BINDING },
      {
        capability: "image",
        provider: "openai",
        model: "gpt-image-1",
        transport: "sync",
        auth: { header: "Authorization", scheme: "Bearer", env: "OPENAI_API_KEY" },
        fields: { prompt: "prompt" },
        result_paths: ["data.0.url"],
        unit: "image",
        price_micros_per_unit: 40_000,
      },
    ],
    // An app binding replaces the deployment's for that capability, wholesale.
    [{ ...DEFAULT_VIDEO_UNDERSTANDING_BINDING, model: "fal-ai/marlin", result_paths: ["text"] }],
  );

  assert.equal(bindings.length, 2);
  const understanding = bindings.find((binding) => binding.capability === "video_understanding");
  assert.equal(understanding?.model, "fal-ai/marlin");

  const table = summarizeBindings(bindings, { FAL_KEY: "k" });
  assert.deepEqual(
    table.map((row) => `${row.capability}:${row.model}:${row.available ? "up" : "down"}`),
    ["video_understanding:fal-ai/marlin:up", "image:gpt-image-1:down"],
  );
  assert.equal(table[1]?.reason, "missing OPENAI_API_KEY");
});

// ---------------------------------------------------------------------------
// The CLI end of it: `app-harness call` is `harness.invoke` with a print statement
// ---------------------------------------------------------------------------

test("the mock answers every capability through the same executor, with real bytes", async () => {
  const attachments: Attachment[] = [
    CLIP,
    AUDIO,
    { ...STILL, url: "mock://artifact/att_still1" },
  ];
  const media = mockMediaProvider();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "bindings app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    mediaBindings: mockBindings(),
    mediaFetch: mockBindingFetch(media, attachments),
    blobs: memoryBlobStore(),
  });

  const described = await harness.invoke?.("video_understanding", { prompt: "q", attachment: CLIP, runId: "r1" });
  assert.match(String(described?.text), /described without decoding it/);
  assert.equal(described?.costMicros, 6_000);

  const transcribed = await harness.invoke?.("stt", { attachment: AUDIO, runId: "r2" });
  assert.match(String(transcribed?.text), /mock transcript of note\.wav/);
  assert.equal(transcribed?.unit, "minute");
  assert.equal(transcribed?.costMicros, 9_000, "90 s × 6,000 µ$/minute");

  const clip = await harness.invoke?.("video", { prompt: "a wave", attachment: { ...STILL, url: "mock://artifact/att_still1" }, params: { duration: "2" }, runId: "r3" });
  assert.equal(clip?.mime, "image/gif", "the mock's clip is a GIF, and the bytes are real");
  assert.equal(clip?.quantity, 2);
  assert.equal(clip?.costMicros, 80_000, "2 s × 40,000 µ$/s");

  const spoken = await harness.invoke?.("tts", { prompt: "hello there", params: { extras: { voice: "ada" } }, runId: "r4" });
  assert.equal(spoken?.mime, "audio/wav");
  assert.equal(spoken?.unit, "kchar");
  harness.close?.();
});

test("a five-minute job completes on the default deadline", async () => {
  // The measured case this replaces: a 280.1 s Kling Pro clip failed at ~51 s under
  // 120 polls × 250 ms. With the deadline it finishes, and the clock is fake so the
  // test still takes milliseconds.
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  let clock = 0;
  let polls = 0;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req_long" }), { status: 200 });
    if (url.endsWith("/status")) {
      polls += 1;
      return new Response(JSON.stringify({ status: clock < 280_000 ? "IN_PROGRESS" : "COMPLETED" }), { status: 200 });
    }
    return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
  }) as unknown as typeof fetch;

  const outcome = await invokeBinding(
    binding,
    { prompt: "a slow shot", params: { duration: 5 } },
    // 2 s per poll: 140 polls reach 280 s, well inside the 10-minute default.
    deps(fetchImpl, { pollIntervalMs: 2_000, pollBackoff: 1, sleep: async () => { clock += 2_000; }, now: () => clock }),
  );
  assert.equal(outcome.url, "https://cdn.example/out.mp4");
  assert.equal(clock, 280_000, "it waited the five minutes, on a fake clock");
  assert.ok(polls > 100);
  assert.equal(DEFAULT_POLL_MAX_WAIT_MS, 600_000, "the default ceiling is ten minutes");
});

test("an attempt cap is still honoured when a caller sets one", async () => {
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req_cap" }), { status: 200 });
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "IN_PROGRESS" }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    invokeBinding(
      binding,
      { prompt: "x" },
      deps(fetchImpl, { pollAttempts: 3, sleep: async () => undefined }),
    ),
    /pollAttempts = 3/,
  );
});

test("a transport failure names the hop and keeps the undici cause", async () => {
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  const fetchImpl = (async () => {
    const error = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
    error.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
    throw error;
  }) as unknown as typeof fetch;

  await assert.rejects(
    invokeBinding(binding, { prompt: "x" }, deps(fetchImpl)),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_provider_error" &&
      /submit — fetch failed \(UND_ERR_CONNECT_TIMEOUT\)/.test(e.message) &&
      // The cause survives, so a log aggregator can group on the real reason.
      (e.cause as { cause?: { code?: string } } | undefined)?.cause?.code === "UND_ERR_CONNECT_TIMEOUT",
  );
});

test("createHarness({ poll }) reaches invoke, and a per-call override wins", async () => {
  // The defect this covers: the knobs existed on BindingDeps and invoke passed
  // neither, so every media app silently inherited a ~50 s ceiling.
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  const never = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req_none" }), { status: 200 });
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "IN_PROGRESS" }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;

  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "poll app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    mediaBindings: [binding],
    mediaFetch: never,
    env: { FAL_KEY: "test-key" },
    poll: { maxWaitMs: 5_000, intervalMs: 40, backoff: 1 },
  });
  const invoke = harness.invoke;
  assert.ok(invoke !== undefined);

  // The call's 200 ms deadline wins over the harness's 5 s one.
  await assert.rejects(
    invoke.call(harness, "video", { prompt: "x", runId: "run_poll_1", poll: { maxWaitMs: 200 } }),
    (e: unknown) => isHarnessError(e) && /poll\.maxWaitMs = 200\b/.test(e.message),
  );
  harness.close?.();
});

// ---------------------------------------------------------------------------
// §3.3 Several references: an array field, in the caller's order
// ---------------------------------------------------------------------------

const REF_A: Attachment = { id: "att_a", modality: "image", mime: "image/png", url: "https://cdn.example/a.png" };
const REF_B: Attachment = { id: "att_b", modality: "image", mime: "image/png", url: "https://cdn.example/b.png" };

function editBinding(overrides: Partial<ModelBinding> = {}): ModelBinding {
  return {
    capability: "image",
    provider: "acme",
    model: "acme/edit",
    transport: "sync",
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt", image_url: "image_url" },
    result_paths: ["images.0.url"],
    unit: "image",
    price_micros_per_unit: 40_000,
    ...overrides,
  } as ModelBinding;
}

test("an array field sends every reference, in order", () => {
  // Gemini's edit endpoint takes `image_urls: [..]`; a bare string there is a 422
  // after the upload and the queue, which is money already spent.
  const binding = editBinding({ fields: { prompt: "prompt", image_url: { name: "image_urls", array: true } } });
  const body = bindingBody(binding, { prompt: "make it dusk", attachments: [REF_A, REF_B] });
  assert.deepEqual(body, { prompt: "make it dusk", image_urls: ["https://cdn.example/a.png", "https://cdn.example/b.png"] });
  // The old string form is untouched: one input, one string.
  const scalar = bindingBody(editBinding(), { prompt: "x", attachments: [REF_A] });
  assert.deepEqual(scalar, { prompt: "x", image_url: "https://cdn.example/a.png" });
});

test("five references into a scalar field is refused, not silently truncated", async () => {
  const binding = editBinding();
  const fetchImpl = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    invokeBinding(binding, { attachments: [REF_A, REF_B] }, deps(fetchImpl)),
    (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && /"array": true/.test(e.message) && /drop 1 of them/.test(e.message),
  );
});

test("four images are four billed images; a job is one", async () => {
  assert.equal(billedQuantity("image", { attachments: [REF_A, REF_B, REF_A, REF_B] }), 4);
  assert.equal(billedQuantity("image", { attachment: REF_A }), 1);
  assert.equal(billedQuantity("job", {}), 1);
  assert.equal(bindingCostMicros("job", 250_000, billedQuantity("job", {})), 250_000);

  const binding = editBinding({ fields: { prompt: "prompt", image_url: { name: "image_urls", array: true } } });
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ images: [{ url: "https://cdn.example/out.png" }] }), { status: 200 })) as unknown as typeof fetch;
  const outcome = await invokeBinding(
    binding,
    { prompt: "gallery", attachments: [REF_A, REF_B, REF_A, REF_B] },
    deps(fetchImpl, { download: false }),
  );
  assert.equal(outcome.quantity, 4);
  assert.equal(outcome.costMicros, 160_000, "4 × 40,000 µ$");
});

test("a job-priced binding bills per run, and the receipt is read when the vendor sends one", async () => {
  const binding = editBinding({
    capability: "video",
    model: "workflows/acme/story",
    fields: { prompt: "prompt" },
    result_paths: ["video.url"],
    unit: "job",
    price_micros_per_unit: 250_000,
  });
  const body = { video: { url: "https://cdn.example/out.mp4" }, usage: { cost: 0.31 } };
  const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const outcome = await invokeBinding(binding, { prompt: "a podcast" }, deps(fetchImpl, { download: false }));
  assert.equal(outcome.quantity, 1);
  assert.equal(outcome.costMicros, 250_000);
  assert.equal(outcome.providerCostUsd, 0.31, "the vendor's own number, beside the estimate");
});

test("invoke journals every reference, so 'which inputs produced this?' is answerable", async () => {
  const store = memoryStore();
  const binding = editBinding({ fields: { prompt: "prompt", image_url: { name: "image_urls", array: true } } });
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example/out.png" }] }), { status: 200 });
    }
    return new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "edit app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store,
    mediaBindings: [binding],
    mediaFetch: fetchImpl,
  });
  await harness.invoke?.("image", { prompt: "x", attachments: [REF_A, REF_B], runId: "run_multi" });
  const record = await store.getRun("run_multi");
  assert.deepEqual((record?.intents[0]?.args as { attachments?: string[] }).attachments, ["att_a", "att_b"]);
  harness.close?.();
});

// ---------------------------------------------------------------------------
// §4.1 Budget before submit, §4.2 download policy
// ---------------------------------------------------------------------------

function videoBinding(): ModelBinding {
  return {
    capability: "video",
    provider: "fal-ai",
    model: "fal-ai/veo",
    transport: "sync",
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt" },
    result_paths: ["video.url"],
    unit: "second",
    price_micros_per_unit: 400_000,
  } as ModelBinding;
}

test("a $4 clip under a $0.05 ceiling is refused before the vendor is called", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
  }) as unknown as typeof fetch;
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "budget app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    mediaBindings: [videoBinding()],
    mediaFetch: fetchImpl,
  });

  const estimate = harness.estimate?.("video", { prompt: "a clip", params: { duration_sec: 10 } });
  assert.equal(estimate?.costMicros, 4_000_000, "10 s × 400,000 µ$/s = $4.00");
  assert.equal(estimate?.costUsd, 4);

  await assert.rejects(
    harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 10 }, budget: { maxCostUsd: 0.05 } }) ?? Promise.resolve(),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "budget_exceeded" &&
      /estimated at \$4\.0000/.test(e.message) &&
      /over the \$0\.0500 ceiling/.test(e.message),
  );
  assert.equal(calls, 0, "nothing was sent, so nothing was charged");
  harness.close?.();
});

test("the estimate is on the result too, so a ledger does not need the price table", async () => {
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
    }
    return new Response(new Uint8Array([0, 0, 0, 1]), { status: 200, headers: { "content-type": "video/mp4" } });
  }) as unknown as typeof fetch;
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "budget app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    mediaBindings: [videoBinding()],
    mediaFetch: fetchImpl,
  });
  const result = await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_est" });
  assert.equal(result?.costMicros, 2_000_000);
  assert.equal(result?.estimateMicros, 2_000_000);
  harness.close?.();
});

test("download: lazy keeps the bytes out of the store until blob() asks", async () => {
  let downloads = 0;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
    }
    downloads += 1;
    void url;
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "video/mp4" } });
  }) as unknown as typeof fetch;
  const blobs = memoryBlobStore();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "lazy app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    blobs,
    download: "lazy",
    mediaBindings: [videoBinding()],
    mediaFetch: fetchImpl,
  });

  const result = await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_lazy" });
  assert.equal(downloads, 0, "no 7 MB copy for a caller who has a CDN");
  assert.ok(result?.artifactId !== undefined, "but the id is there to ask for later");
  assert.equal(result?.mime, undefined);

  const bytes = await harness.blob?.(String(result?.artifactId));
  assert.deepEqual(bytes, new Uint8Array([1, 2, 3, 4]));
  assert.equal(downloads, 1);
  // Second ask is served from the store: one fetch, however many readers.
  await harness.blob?.(String(result?.artifactId));
  assert.equal(downloads, 1);
  harness.close?.();
});

test("download: never stores nothing at all, and says so", async () => {
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
    }
    return new Response(new Uint8Array([9]), { status: 200 });
  }) as unknown as typeof fetch;
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "never app" }),
    provider: scriptedProvider([{ text: "unused" }]),
    store: memoryStore(),
    download: "never",
    mediaBindings: [videoBinding()],
    mediaFetch: fetchImpl,
  });
  const result = await harness.invoke?.("video", { prompt: "a clip", params: { duration_sec: 5 }, runId: "run_never" });
  assert.equal(result?.artifactId, undefined, "no id for bytes nobody kept");
  assert.equal(result?.url, "https://cdn.example/out.mp4", "the vendor url is still the answer");
  assert.equal(await harness.blob?.("anything"), undefined);
  harness.close?.();
});

/** The smallest mp4 this package's reader understands: moov → mvhd v0. */
function mp4Of(durationMs: number): Uint8Array {
  const mvhd = new Uint8Array(28);
  const view = new DataView(mvhd.buffer);
  view.setUint32(0, 28);                          // box size
  mvhd.set([0x6d, 0x76, 0x68, 0x64], 4);          // 'mvhd'
  view.setUint32(20, 1_000);                      // timescale
  view.setUint32(24, durationMs);                 // duration in units
  const moov = new Uint8Array(36);
  const moovView = new DataView(moov.buffer);
  moovView.setUint32(0, 36);
  moov.set([0x6d, 0x6f, 0x6f, 0x76], 4);          // 'moov'
  moov.set(mvhd, 8);
  return moov;
}

test("a clip half the requested length fails here, not in AVPlayer", async () => {
  // The vendor bug this catches: 5 s requested, 2 s returned, a player that shows
  // nothing and a log that says the call succeeded.
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/short.mp4" } }), { status: 200 });
    }
    void url;
    return new Response(mp4Of(2_000), { status: 200, headers: { "content-type": "video/mp4" } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    invokeBinding(videoBinding(), { prompt: "a clip", params: { duration_sec: 5 } }, deps(fetchImpl, { download: true })),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_provider_error" &&
      /asked for 5 s and returned 2\.0 s/.test(e.message) &&
      e.detail["hop"] === "duration",
  );

  // The honest neighbour: a 5 s request answered with 4.6 s is a vendor rounding a
  // frame, not a broken clip.
  const ok = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ video: { url: "https://cdn.example/ok.mp4" } }), { status: 200 });
    }
    return new Response(mp4Of(4_600), { status: 200, headers: { "content-type": "video/mp4" } });
  }) as unknown as typeof fetch;
  const outcome = await invokeBinding(videoBinding(), { prompt: "a clip", params: { duration_sec: 5 } }, deps(ok, { download: true }));
  assert.equal(outcome.quantity, 5);
});

// ---------------------------------------------------------------------------
// Transport: connect failures retry, a response never does
// ---------------------------------------------------------------------------

function connectError(code: string): Error {
  const e = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
  e.cause = { code };
  return e;
}

test("a connect failure is retried, because the request never reached the vendor", async () => {
  // Measured on a real integration: 5 of 12 live calls died on transport before they
  // added retries, 0 of 30 after. Node's fetch gives up at a 10 s connect.
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  let attempts = 0;
  let posts = 0;
  const flaky = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    attempts += 1;
    if (init?.method === "POST") posts += 1;
    if (posts > 0 && attempts <= 2) throw connectError("UND_ERR_CONNECT_TIMEOUT");
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req_r" }), { status: 200 });
    const url = String(_input);
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "COMPLETED" }), { status: 200 });
    return new Response(JSON.stringify({ video: { url: "https://cdn.example/out.mp4" } }), { status: 200 });
  }) as unknown as typeof fetch;

  const outcome = await invokeBinding(
    binding,
    { prompt: "x", params: { duration: 2 } },
    deps(flaky, { sleep: async () => undefined, download: false }),
  );
  assert.equal(posts, 3, "two failed submits, then the real one");
  assert.equal(attempts, 5, "and exactly one poll plus one result fetch, neither retried");
  assert.equal(outcome.url, "https://cdn.example/out.mp4");
});

test("a connect failure that never recovers names the attempts, and a non-network error is not retried", async () => {
  const binding: ModelBinding = { ...DEFAULT_VIDEO_GENERATION_BINDING, endpoint: "https://queue.example/kling" };
  let dead = 0;
  const unreachable = (async () => {
    dead += 1;
    throw connectError("UND_ERR_CONNECT_TIMEOUT");
  }) as unknown as typeof fetch;

  await assert.rejects(
    invokeBinding(binding, { prompt: "x" }, deps(unreachable, { sleep: async () => undefined })),
    (e: unknown) =>
      isHarnessError(e) &&
      /after 3 attempts/.test(e.message) &&
      /nothing was sent to the model/.test(e.message) &&
      e.detail["cause"] === "UND_ERR_CONNECT_TIMEOUT",
  );
  assert.equal(dead, 3, "three attempts, not one");

  let plain = 0;
  const broken = (async () => {
    plain += 1;
    throw new Error("something else entirely");
  }) as unknown as typeof fetch;
  await assert.rejects(invokeBinding(binding, { prompt: "x" }, deps(broken, { sleep: async () => undefined })));
  assert.equal(plain, 1, "an error that is not a connect failure is not retried");
});

// ---------------------------------------------------------------------------
// §8 The unit fal's cheapest image models actually bill in
// ---------------------------------------------------------------------------

test("per-megapixel billing reads the output's own pixels", async () => {
  // fal-ai/flux/schnell is $0.003 per megapixel, not per image: 231 of fal's endpoints
  // bill this way, and `image` could not express it.
  const binding: ModelBinding = {
    capability: "image",
    provider: "fal",
    model: "fal-ai/flux/schnell",
    transport: "sync",
    auth: { header: "", scheme: "", env: "" },
    fields: { prompt: "prompt" },
    result_paths: ["images.0.url"],
    unit: "megapixel",
    price_micros_per_unit: 3_000,
  } as ModelBinding;

  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return new Response(
        JSON.stringify({ images: [{ url: "https://cdn.example/a.png", width: 1024, height: 768 }] }),
        { status: 200 },
      );
    }
    return new Response(new Uint8Array([0x89]), { status: 200 });
  }) as unknown as typeof fetch;

  const outcome = await invokeBinding(binding, { prompt: "a kettle" }, deps(fetchImpl, { download: false }));
  assert.equal(Math.round(outcome.quantity * 1e6), 786_432, "1024 × 768 = 0.786432 MP");
  assert.equal(outcome.costMicros, 2_359, "0.786432 × 3,000 µ$/MP");

  // Before the call, the estimate assumes 1 MP unless the request names a size.
  assert.equal(billedQuantity("megapixel", { prompt: "x" }), 1);
  assert.equal(billedQuantity("megapixel", { prompt: "x", params: { image_size: { width: 2048, height: 1024 } } }), 2.097152);
});
