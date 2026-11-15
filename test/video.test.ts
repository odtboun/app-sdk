import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import { mimeFromMagic, mp4DurationMs } from "../src/media/attachments.ts";
import {
  DEFAULT_VIDEO_UNDERSTANDING_SPEC,
  MARLIN_VIDEO_UNDERSTANDING_SPEC,
  falMediaProvider,
} from "../src/media/fal.ts";
import { memoryBlobStore } from "../src/media/blobs.ts";
import { mockMediaProvider } from "../src/media/mock.ts";
import { DEFAULT_MEDIA_PRICING, videoUnderstandingCostMicroUsd } from "../src/media/pricing.ts";
import { VIDEO_DESCRIBE, isMediaTool } from "../src/media/tools.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { sqliteStore } from "../src/store/sqlite.ts";
import type { Attachment, ChatRequest, MediaProvider, Provider, RunResult } from "../src/types.ts";

/**
 * Video in — docs/MEDIA.md §5's three routes, and §6's two video shapes.
 *
 * The claims these tests make, in the order the contract makes them:
 *
 *   - a clip is resolved by hook, then by the media provider, then it fails;
 *   - the provider route is **one journaled call**, replayed on resume, priced
 *     per second of clip, and it does not touch `appPrefixHash`;
 *   - the request body Fal receives is exactly the documented one, and a missing
 *     url fails before the first fetch;
 *   - generation with a video reference is video-to-video, not image-to-video.
 */

const RUNNER = fileURLToPath(new URL("./fixtures/video-runner.ts", import.meta.url));

const VIDEO_ATTACHMENT: Attachment = {
  id: "att_video1",
  modality: "video",
  mime: "video/mp4",
  name: "clip.mp4",
  bytes: 240_000,
  width: 640,
  height: 360,
  duration_ms: 3000,
};

/** A text provider that does not take a clip: the media provider has to describe it. */
function textOnlyProvider(inner: Provider): Provider {
  return { ...inner, media: { image: true, audio: true, video: false } };
}

function recording(inner: Provider): { provider: Provider; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    provider: {
      ...inner,
      async *stream(req: ChatRequest, signal: AbortSignal) {
        requests.push(structuredClone({ ...req, blobs: undefined }));
        yield* inner.stream(req, signal);
      },
    },
  };
}

// ---------------------------------------------------------------------------
// The mock's understanding: deterministic, and priced per second
// ---------------------------------------------------------------------------

test("the mock understands a clip deterministically, from its metadata, and §8 prices it per second", async () => {
  const a = mockMediaProvider();
  const b = mockMediaProvider();
  const first = await a.understandVideo({ attachment: VIDEO_ATTACHMENT, prompt: "what happens?" });
  const second = await b.understandVideo({ attachment: VIDEO_ATTACHMENT, prompt: "what happens?" });

  assert.equal(first.text, second.text, "same attachment ⇒ same description, across instances");
  assert.equal(first.durationMs, 3000, "the clip's own duration, not a guess");
  // Derived from the attachment the caller handed in, plus the fixed phrase.
  assert.match(first.text, /clip\.mp4/);
  assert.match(first.text, /video\/mp4/);
  assert.match(first.text, /3\.0 s/);
  assert.match(first.text, /described without decoding it/);

  // §8: 2,000 µ$ per second of video, so a three-second clip is 6,000 µ$.
  assert.equal(videoUnderstandingCostMicroUsd(first.durationMs), 6_000);
  assert.equal(DEFAULT_MEDIA_PRICING.videoUnderstandingMicroUsdPerSecond, 2_000, "Fal lists $0.01 per 5 s");

  // A clip with no duration is still billable: 5 s, never free.
  const undated = await a.understandVideo({
    attachment: { ...VIDEO_ATTACHMENT, id: "att_noduration", duration_ms: undefined },
    prompt: "what happens?",
  });
  assert.equal(undated.durationMs, 5_000);
  assert.equal(videoUnderstandingCostMicroUsd(undated.durationMs), 10_000);

  // `detailed` is a pass, not a new provider call.
  const detailed = await a.understandVideo({ attachment: VIDEO_ATTACHMENT, prompt: "what happens?", detailed: true });
  assert.match(detailed.text, /Detailed pass/);
  assert.equal(a.calls, 3);
});

test("the media capability matrix says who can understand video", () => {
  assert.equal(mockMediaProvider().capabilities.videoUnderstanding, true);
  assert.equal(falMediaProvider({ apiKey: "test-key" }).capabilities.videoUnderstanding, true);
});

// ---------------------------------------------------------------------------
// Route two: one journaled step, in the tail, out of the prefix
// ---------------------------------------------------------------------------

test("a configured media provider describes the clip: one journaled step, in the tail, prefix untouched", async () => {
  const media = mockMediaProvider();
  const { provider, requests } = recording(textOnlyProvider(scriptedProvider([{ text: "a clip of waves" }])));
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video test app" }),
    provider,
    media,
    tools: [],
  });

  const plain = await harness.run({ input: "what happens in this clip" });
  const result = await harness.run({
    input: "what happens in this clip",
    attachments: [VIDEO_ATTACHMENT],
    runId: "video-describe",
  });

  assert.equal(result.status, "ok");
  assert.equal(media.calls, 1, "one understanding call for one clip");

  // Invariant 1: a clip, like any attachment, cannot move the prefix.
  assert.equal(result.metrics.appPrefixHash, plain.metrics.appPrefixHash);
  assert.equal(result.metrics.prefixTokensEst, plain.metrics.prefixTokensEst);

  const sent = requests.at(-1);
  assert.ok(sent !== undefined);
  const user = sent.messages.at(-1);
  assert.ok(user !== undefined);
  assert.equal(typeof user.content, "string", "a described clip is text: nothing is sent as a media part");
  const tail = user.content as string;

  // The clip keeps its own block, and the description sits directly under it.
  assert.match(tail, /# Attachment: clip\.mp4\n\n\{"bytes":240000,"duration_ms":3000,"height":360,"id":"att_video1","mime":"video\/mp4","modality":"video","width":640\}/);
  assert.match(tail, /# Video: clip\.mp4\n\nclip\.mp4 is a short clip/);
  assert.ok(
    tail.indexOf("# Video: clip.mp4") > tail.indexOf("# Attachment: clip.mp4"),
    "the description follows the attachment it describes",
  );
  assert.ok(tail.indexOf("# Video: clip.mp4") === tail.indexOf("# Video:"), "exactly one video block");

  // §8: the understanding is media cost, per second, and it reaches the metrics.
  assert.equal(result.metrics.mediaCostUsd, 0.006, "3 s × 2,000 µ$");
  const described = result.events.filter((e) => e.t === "media.generated");
  assert.equal(described.length, 1);
  const event = described[0];
  assert.ok(event !== undefined && event.t === "media.generated");
  assert.deepEqual(event.data, {
    id: "att_video1",
    modality: "video",
    mime: "video/mp4",
    provider: "mock",
    model: "video-understanding",
    costMicroUsd: 6_000,
    tool: VIDEO_DESCRIBE,
  });

  // A text answer is not an artifact: nothing was generated, only read.
  assert.deepEqual(result.artifacts, []);
});

test("a replayed run returns the same description and the same cost, without calling again", async () => {
  const media = mockMediaProvider();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video replay app" }),
    provider: textOnlyProvider(scriptedProvider([{ text: "seen it" }])),
    media,
    tools: [],
  });

  const first = await harness.run({ input: "describe the clip", attachments: [VIDEO_ATTACHMENT], runId: "video-replay" });
  const second = await harness.run({ input: "describe the clip", attachments: [VIDEO_ATTACHMENT], runId: "video-replay" });
  assert.equal(media.calls, 1);
  assert.equal(second.metrics.mediaCostUsd, first.metrics.mediaCostUsd);
  assert.equal(second.status, "ok");
});

test("a resumed run replays the journaled description instead of buying it again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "leftspin-video-"));
  try {
    const journal = join(dir, "journal.db");
    const calls = join(dir, "calls.txt");

    // The child dies inside putResult for video.describe: the description is
    // durable, the run is not finished.
    const child = spawnSync(process.execPath, [RUNNER, journal, calls, "after-describe"], { encoding: "utf8" });
    assert.equal(child.status, 9, `the child should die after the description is durable; stderr: ${child.stderr}`);
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "one understanding call, then death");

    // What it left behind: a journaled result at a step no model step can use.
    const crashed = sqliteStore({ path: journal });
    const record = await crashed.getRun("video-crash-child");
    crashed.close?.();
    assert.ok(record !== null);
    assert.equal(record.status, null, "the run never reached a terminal status");
    const describeRow = record.results.find((r) => r.tool === VIDEO_DESCRIBE);
    assert.ok(describeRow !== undefined, "the description was committed before the crash");
    assert.equal(describeRow.step, -1, "it is not a model step");
    assert.equal(record.intents.filter((i) => i.tool === VIDEO_DESCRIBE).length, 1, "the intent is on disk too");

    // Resume in this process, with its own media provider that counts calls.
    const media: MediaProvider = mockMediaProvider();
    let paidCalls = 0;
    const counted: MediaProvider = {
      ...media,
      async understandVideo(req) {
        paidCalls += 1;
        return await media.understandVideo(req);
      },
    };
    const requests: ChatRequest[] = [];
    const inner = textOnlyProvider(scriptedProvider([{ text: "described" }]));
    const harness = await createHarness({
      context: defineAppContext({ systemPrompt: "video crash test app: describe a clip exactly once" }),
      provider: {
        ...inner,
        async *stream(req, signal) {
          requests.push(structuredClone({ ...req, blobs: undefined }));
          yield* inner.stream(req, signal);
        },
      },
      tools: [],
      media: counted,
      store: sqliteStore({ path: journal }),
      limits: { maxSteps: 4 },
    });

    const resumed: RunResult = await harness.run({
      input: "what happens in this clip",
      attachments: [VIDEO_ATTACHMENT],
      runId: "video-crash-child",
    });
    harness.close?.();

    assert.equal(resumed.status, "ok");
    assert.equal(paidCalls, 0, "the description came back from the journal, not from the provider");
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "exactly one paid call, across two processes");
    assert.equal(resumed.metrics.mediaCostUsd, 0.006, "the cost is counted once");

    // ...and the resumed request carries the same description.
    const user = requests.at(-1)?.messages.at(-1);
    assert.ok(user !== undefined && typeof user.content === "string");
    assert.match(user.content, /# Video: clip\.mp4\n\nclip\.mp4 is a short clip/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Route three: fail closed, naming both routes
// ---------------------------------------------------------------------------

test("with no hook and no understanding provider, video fails closed naming both routes", async () => {
  const { provider } = recording(textOnlyProvider(scriptedProvider([{ text: "should not happen" }])));
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video fail-closed app" }),
    provider,
    tools: [],
  });

  await assert.rejects(
    harness.run({ input: "what happens in this clip", attachments: [VIDEO_ATTACHMENT] }),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_unsupported" &&
      /att_video1/.test(e.message) &&
      /frameExtractor/.test(e.message) &&
      /media provider/.test(e.message) &&
      /videoUnderstanding/.test(e.message) &&
      /no ffmpeg|will not transcode/.test(e.message),
  );
});

test("the same failure names a configured provider that cannot understand video", async () => {
  // A provider that generates video but cannot read it.
  const media: MediaProvider = {
    ...mockMediaProvider(),
    name: "generator-only",
    capabilities: { image: true, video: true, videoUnderstanding: false, transcribe: true, speech: true },
  };
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video fail-closed app" }),
    provider: textOnlyProvider(scriptedProvider([{ text: "should not happen" }])),
    media,
    tools: [],
  });

  await assert.rejects(
    harness.run({ input: "what happens in this clip", attachments: [VIDEO_ATTACHMENT] }),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_unsupported" &&
      /generator-only/.test(e.message) &&
      /videoUnderstanding: false/.test(e.message) &&
      /frameExtractor/.test(e.message),
  );
});

// ---------------------------------------------------------------------------
// The Fal adapter: the exact wire shapes, and the url guard before the fetch
// ---------------------------------------------------------------------------

interface FalCall {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A fake Fal queue: submit, COMPLETED, then whatever body the test wants back. */
function fakeFal(response: Record<string, unknown>): { fetchImpl: typeof fetch; calls: FalCall[] } {
  const calls: FalCall[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // The queue has three legs, and only the submit is worth asserting on.
    if (url.endsWith("/status")) return new Response(JSON.stringify({ status: "COMPLETED" }), { status: 200 });
    if (url.endsWith("/response")) {
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
    calls.push({ url, body, headers });
    return new Response(
      JSON.stringify({ status_url: "https://queue.example/status", response_url: "https://queue.example/response" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test("Fal: understanding needs a reachable url, and fails before any fetch", async () => {
  let fetched = 0;
  const guarded = (async () => {
    fetched += 1;
    throw new Error("no fetch may happen for an attachment with no url");
  }) as unknown as typeof fetch;

  const provider = falMediaProvider({ apiKey: "test-key", fetchImpl: guarded });
  await assert.rejects(
    provider.understandVideo({ attachment: { ...VIDEO_ATTACHMENT, url: undefined }, prompt: "what happens?" }),
    (e: unknown) =>
      isHarnessError(e) &&
      e.code === "media_invalid" &&
      /att_video1/.test(e.message) &&
      /url/.test(e.message) &&
      /video_url/.test(e.message),
  );
  assert.equal(fetched, 0, "media_invalid is raised before the first fetch");
});

test("Fal: the understanding body is exactly {video_url, prompt, detailed_analysis?}", async () => {
  const { fetchImpl, calls } = fakeFal({ output: "a dog runs across a beach" });
  const provider = falMediaProvider({ apiKey: "test-key", fetchImpl });
  const linked: Attachment = { ...VIDEO_ATTACHMENT, url: "https://cdn.example/clip.mp4" };

  const plain = await provider.understandVideo({ attachment: linked, prompt: "what happens?" });
  assert.equal(calls[0]?.url, "https://queue.fal.run/fal-ai/video-understanding", "the default model is Fal's");
  assert.deepEqual(calls[0]?.body, { video_url: "https://cdn.example/clip.mp4", prompt: "what happens?" });
  assert.equal(calls[0]?.headers["authorization"], "Key test-key");
  assert.equal(plain.text, "a dog runs across a beach");
  assert.equal(plain.durationMs, 3000, "the attachment's own duration");

  const detailed = await provider.understandVideo({ attachment: linked, prompt: "what happens?", detailed: true });
  assert.deepEqual(calls[1]?.body, {
    video_url: "https://cdn.example/clip.mp4",
    prompt: "what happens?",
    detailed_analysis: true,
  });
  assert.ok(detailed.text.length > 0);
});

test("Fal: marlin is the same executor with a different binding, not a second code path", async () => {
  // The contract's second shape: `{scene, events[], text}` → text.
  const { fetchImpl, calls } = fakeFal({
    scene: "a platform at dusk",
    events: [{ t: 0, event: "train arrives" }],
    text: "a train arrives at a platform at dusk",
  });
  const provider = falMediaProvider({
    apiKey: "test-key",
    fetchImpl,
    videoUnderstanding: MARLIN_VIDEO_UNDERSTANDING_SPEC,
  });

  const result = await provider.understandVideo({
    attachment: { ...VIDEO_ATTACHMENT, url: "https://cdn.example/clip.mp4" },
    prompt: "caption this",
  });

  assert.equal(calls[0]?.url, "https://queue.fal.run/fal-ai/marlin");
  assert.deepEqual(calls[0]?.body, { video_url: "https://cdn.example/clip.mp4", prompt: "caption this" });
  assert.equal(result.text, "a train arrives at a platform at dusk", "read from `textPath`, not from a branch");

  // The binding is data: a dotted response path works too.
  const dotted = fakeFal({ data: { text: "nested answer" } });
  const other = falMediaProvider({
    apiKey: "test-key",
    fetchImpl: dotted.fetchImpl,
    videoUnderstanding: { model: "vendor/custom-vision", textPath: "data.text", promptField: "instruction", videoUrlField: "video" },
  });
  const nested = await other.understandVideo({
    attachment: { ...VIDEO_ATTACHMENT, url: "https://cdn.example/clip.mp4" },
    prompt: "describe",
  });
  assert.deepEqual(dotted.calls[0]?.body, { video: "https://cdn.example/clip.mp4", instruction: "describe" });
  assert.equal(nested.text, "nested answer");
  assert.equal(dotted.calls[0]?.url, "https://queue.fal.run/vendor/custom-vision");

  assert.equal(DEFAULT_VIDEO_UNDERSTANDING_SPEC.textPath, "output");
});

test("Fal: a video reference is video-to-video and sends {prompt, video_url} only", async () => {
  const { fetchImpl, calls } = fakeFal({ video: { url: "https://cdn.example/out.mp4" } });
  const provider = falMediaProvider({ apiKey: "test-key", fetchImpl, videoModel: "fal-ai/kling-video/v2/video-to-video/edit" });

  const result = await provider.generateVideo({
    prompt: "make it night",
    aspect: "16:9",
    durationSec: 4,
    reference: { ...VIDEO_ATTACHMENT, url: "https://cdn.example/in.mp4" },
  });

  assert.deepEqual(calls[0]?.body, { prompt: "make it night", video_url: "https://cdn.example/in.mp4" });
  assert.equal(calls[0]?.url, "https://queue.fal.run/fal-ai/kling-video/v2/video-to-video/edit");
  assert.equal(result.mode, "video-to-video");
  assert.equal(result.mime, "video/mp4");
  assert.equal(result.costMicroUsd, 4 * DEFAULT_MEDIA_PRICING.videoMicroUsdPerSecond, "per second, §8");
});

test("Fal: an image reference is image-to-video, and a video reference must have a url", async () => {
  const { fetchImpl, calls } = fakeFal({ video: { url: "https://cdn.example/out.mp4" } });
  const provider = falMediaProvider({ apiKey: "test-key", fetchImpl, videoModel: "fal-ai/wan/image-to-video" });

  const still = await provider.generateVideo({
    prompt: "let it move",
    aspect: "9:16",
    durationSec: 5,
    reference: { id: "att_still", modality: "image", mime: "image/png", url: "https://cdn.example/still.png" },
  });
  assert.deepEqual(calls[0]?.body, {
    prompt: "let it move",
    aspect_ratio: "9:16",
    duration: "5",
    image_url: "https://cdn.example/still.png",
  });
  assert.equal(still.mode, "image-to-video");

  // A video reference with no url cannot be sent: Fal has no inline variant.
  let fetches = 0;
  const guarded = falMediaProvider({
    apiKey: "test-key",
    videoModel: "fal-ai/kling-video/v2/video-to-video/edit",
    fetchImpl: (async () => {
      fetches += 1;
      throw new Error("must not fetch");
    }) as unknown as typeof fetch,
  });
  await assert.rejects(
    guarded.generateVideo({ prompt: "edit", reference: VIDEO_ATTACHMENT }),
    (e: unknown) => isHarnessError(e) && e.code === "media_invalid" && /att_video1/.test(e.message) && /url/.test(e.message),
  );
  assert.equal(fetches, 0, "refused before the first fetch");
});

// ---------------------------------------------------------------------------
// generate_video takes a video reference: video-to-video, journaled once
// ---------------------------------------------------------------------------

const GENERATE_VIDEO_DECL = {
  name: "generate_video",
  description:
    "Generate a short silent clip from a text prompt. Pass reference_id to animate an image or edit a video. Returns an attachment.",
  schema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, description: "what happens in the clip" },
      reference_id: { type: "string", description: "id of an image or video attachment in this run" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

test("generate_video passes a video attachment through as the reference: video-to-video, exactly once", async () => {
  const media = mockMediaProvider();
  const blobs = memoryBlobStore();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video edit app", tools: [GENERATE_VIDEO_DECL] }),
    provider: scriptedProvider([
      { toolCalls: [{ name: "generate_video", args: { prompt: "make it night", reference_id: "att_video1" } }] },
      { text: "here is your edit" },
    ]),
    media,
    blobs,
    tools: [],
    limits: { maxSteps: 4 },
  });

  const result = await harness.run({
    input: "make this clip night",
    attachments: [{ ...VIDEO_ATTACHMENT, url: "https://cdn.example/in.mp4" }],
    runId: "video-to-video",
  });

  assert.equal(result.status, "ok");
  const artifact = result.artifacts[0];
  assert.ok(artifact !== undefined);
  assert.equal(artifact.mode, "video-to-video", "the mode is on the result, not just in a log line");
  assert.equal(artifact.mime, "image/gif", "the mock's clip is a real GIF (MEDIA.md §12 note 5)");
  // One second of generated clip at §8's 40,000 µ$/s. No understanding call: the
  // mock text provider declares video, so it reads the tail block itself.
  assert.equal(result.metrics.mediaCostUsd, 0.04);
  assert.equal(result.events.filter((e) => e.t === "media.generated" && e.data.tool === VIDEO_DESCRIBE).length, 0);

  // Exactly-once: the same run replays the artifact rather than generating again.
  const replayed = await harness.run({
    input: "make this clip night",
    attachments: [{ ...VIDEO_ATTACHMENT, url: "https://cdn.example/in.mp4" }],
    runId: "video-to-video",
  });
  assert.deepEqual(replayed.artifacts, result.artifacts);
  assert.equal(
    result.events.filter((e) => e.t === "tool.call").length,
    1,
    "one generation call, replayed on the second run",
  );
});

test("generate_video refuses an audio reference by name", async () => {
  const memo: Attachment = { id: "att_memo", modality: "audio", mime: "audio/wav", name: "memo.wav", duration_ms: 1000 };
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video edit app", tools: [GENERATE_VIDEO_DECL] }),
    provider: scriptedProvider([
      { toolCalls: [{ name: "generate_video", args: { prompt: "edit", reference_id: "att_memo" } }] },
      { text: "done" },
    ]),
    media: mockMediaProvider(),
    tools: [],
    limits: { maxSteps: 4 },
  });

  const result = await harness.run({ input: "edit this", attachments: [memo] });
  const toolResult = result.events.find((e) => e.t === "tool.result");
  assert.ok(toolResult !== undefined && toolResult.t === "tool.result");
  assert.equal(toolResult.ok, false);
  assert.match(String(toolResult.error), /audio/);
  assert.match(String(toolResult.error), /animates an image or edits a video/);
  assert.deepEqual(result.artifacts, []);
});

test("an MP4's duration is read from mvhd, so a real clip bills its own seconds", () => {
  // A hand-built `moov > mvhd` (version 0): timescale 600, duration 1800 = 3 s.
  const box = (type: string, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(Uint8Array.from(type, (c) => c.charCodeAt(0)), 4);
    out.set(body, 8);
    return out;
  };
  const mvhdBody = new Uint8Array(100);
  const view = new DataView(mvhdBody.buffer);
  view.setUint32(12, 600); // timescale, after version/flags + creation + modification
  view.setUint32(16, 1800); // duration in timescale units
  const moov = box("moov", box("mvhd", mvhdBody));
  const ftyp = box("ftyp", Uint8Array.from("isomisom".split("").map((c) => c.charCodeAt(0))));
  const file = Uint8Array.from([...ftyp, ...moov]);

  assert.equal(mp4DurationMs(file), 3000);
  assert.equal(mimeFromMagic(file), "video/mp4");
  // No moov (a fragmented or truncated file) is a legitimate "unknown", not a crash.
  assert.equal(mp4DurationMs(ftyp), undefined);
  assert.equal(mp4DurationMs(new Uint8Array(4)), undefined);
});

test("the video describe step is not a model-facing tool", async () => {
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "video app" }),
    provider: textOnlyProvider(scriptedProvider([{ text: "x" }])),
    media: mockMediaProvider(),
    tools: [],
  });
  assert.deepEqual(
    (harness.context?.toolDecls ?? []).map((d) => d.name),
    ["generate_image", "generate_video", "speak", "transcribe"],
    "the zero-config path derives exactly the four model-facing media tools",
  );
  assert.equal(
    (harness.context?.toolDecls ?? []).some((d) => d.name === VIDEO_DESCRIBE),
    false,
    "video.describe is the harness's own step, never a declaration the model can call",
  );
  assert.equal(isMediaTool(VIDEO_DESCRIBE), true, "but its result still carries media provenance");
  assert.equal(isMediaTool("generate_video"), true);
  assert.equal(isMediaTool("search"), false);
});
