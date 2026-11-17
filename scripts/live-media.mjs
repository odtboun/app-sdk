/**
 * Live verification against a real fal account. This spends money — read the cap.
 *
 *   FAL_KEY=… node scripts/live-media.mjs          # default cap $0.10
 *   FAL_KEY=… node scripts/live-media.mjs 0.25     # your cap (hard ceiling $1.00)
 *
 * It is not part of `npm test` and never will be: a job queue that bills per second does
 * not belong in a pull request. It is the manual step that turns "written against fal's
 * documented contract" into a measured table, and the cheapest set of calls that covers
 * every path: queue submit/poll/result, bytes out, per-megapixel billing from the output
 * itself, the upload seam on an image-to-image edit, artifact chaining, submit-and-return
 * with a resume, kchar and minute units, a flat `job` unit, and video understanding.
 *
 * Roughly $0.06 at the rates of 2026-11-17 (fal-ai/flux/schnell $0.003/MP,
 * flux/dev/image-to-image $0.025/MP, ltx-video $0.02/video, video-understanding $0.01/5 s,
 * kokoro $0.02/1k chars, whisper ~$0.006/minute). Prices come from
 * `api.fal.ai/v1/models/pricing`, which is also how the constants below were checked.
 */
import { createHarness, defineAppContext, memoryBlobStore, memoryStore, falStorage, scriptedProvider } from "../src/index.ts";

const KEY = process.env.FAL_KEY;
if (KEY === undefined || KEY === "") throw new Error("FAL_KEY is not set");

const cap = Math.min(Number(process.argv[2] ?? 0.1), 1.0);
let spent = 0;
const rows = [];

function record(label, value) {
  const micros = value.costMicros ?? 0;
  spent += micros;
  rows.push({ label, micros });
  console.log(
    `${label.padEnd(20)} ${String(value.model ?? "").padEnd(34)} ${String(value.wallMs ?? "").padStart(7)}ms  ` +
      `${value.quantity} × ${value.unit}  $${(micros / 1e6).toFixed(5)}`,
  );
  if (spent / 1e6 > cap) throw new Error(`budget guard tripped: $${(spent / 1e6).toFixed(4)} > $${cap}`);
}

const bindings = [
  {
    capability: "image",
    provider: "fal",
    model: "fal-ai/flux/schnell",
    transport: "queue",
    auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
    fields: { prompt: "prompt" },
    result_paths: ["images.0.url"],
    // Billed per output megapixel, and the output's own pixels are the quantity.
    unit: "megapixel",
    price_micros_per_unit: 3_000,
  },
  {
    capability: "video",
    provider: "fal",
    model: "fal-ai/ltx-video",
    transport: "queue",
    auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
    fields: { prompt: "prompt" },
    result_paths: ["video.url"],
    // A flat per-video price: the `job` unit exists for exactly this.
    unit: "job",
    price_micros_per_unit: 20_000,
  },
  {
    capability: "video_understanding",
    provider: "fal",
    model: "fal-ai/video-understanding",
    transport: "queue",
    auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
    fields: { prompt: "prompt", video_url: "video_url" },
    result_paths: ["output", "text"],
    unit: "second",
    price_micros_per_unit: 2_000,
  },
];

const ttsBinding = {
  capability: "tts",
  provider: "fal",
  model: "fal-ai/kokoro/american-english",
  transport: "queue",
  auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
  fields: { prompt: "text" },
  result_paths: ["audio.url"],
  unit: "kchar",
  price_micros_per_unit: 20_000,
};

const sttBinding = {
  capability: "stt",
  provider: "fal",
  model: "fal-ai/whisper",
  transport: "queue",
  auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
  fields: { audio_url: "audio_url" },
  result_paths: ["text"],
  unit: "minute",
  price_micros_per_unit: 6_000,
};

const harness = await createHarness({
  context: defineAppContext({ systemPrompt: "live media verification" }),
  provider: scriptedProvider([{ text: "unused" }]),
  store: memoryStore(),
  blobs: memoryBlobStore(),
  mediaBindings: bindings,
  upload: falStorage({ apiKey: KEY }),
  poll: { maxWaitMs: 300_000, intervalMs: 1_000 },
});

// 1. A generation priced per output megapixel, with real bytes downloaded.
let t = Date.now();
const image = await harness.invoke("image", {
  prompt: "a single red kettle on a white table, product photo",
  runId: "live-image-1",
  budget: { maxCostUsd: 0.02 },
});
record("image", { model: image.model, wallMs: Date.now() - t, quantity: image.quantity, unit: image.unit, costMicros: image.costMicros });
const bytes = image.artifactId === undefined ? undefined : await harness.blob(image.artifactId);
if (bytes === undefined) throw new Error("no bytes behind the artifact");
const magic = Array.from(bytes.subarray(0, 4)).map((b) => b.toString(16).padStart(2, "0")).join("");
console.log(`  ${String(image.artifactId)} · ${bytes.length} bytes · ${magic.startsWith("89504e47") ? "PNG" : "JPEG"} · ${image.url ?? "-"}`);

// 2. The upload seam, by chaining the artifact above: no public url anywhere.
t = Date.now();
const edited = await harness.invoke("image", {
  binding: {
    capability: "image",
    provider: "fal",
    model: "fal-ai/flux/dev/image-to-image",
    transport: "queue",
    auth: { header: "Authorization", scheme: "Key", env: "FAL_KEY" },
    fields: { prompt: "prompt", image_url: "image_url" },
    result_paths: ["images.0.url"],
    unit: "megapixel",
    price_micros_per_unit: 25_000,
  },
  prompt: "the same kettle, photographed at dusk",
  attachment: { id: String(image.artifactId), modality: "image", mime: image.mime ?? "image/jpeg", name: "kettle.jpg" },
  runId: "live-i2i-1",
  budget: { maxCostUsd: 0.05 },
});
record("image edit", { model: edited.model, wallMs: Date.now() - t, quantity: edited.quantity, unit: edited.unit, costMicros: edited.costMicros });
console.log(`  uploaded our own bytes · ${edited.mime ?? "?"} back`);

// 3. Speech out, then the same audio back in: kchar and minute units, one round trip.
t = Date.now();
const speech = await harness.invoke("tts", { binding: ttsBinding, prompt: "The parcel arrived this morning.", runId: "live-tts-1", budget: { maxCostUsd: 0.05 } });
record("speech", { model: speech.model, wallMs: Date.now() - t, quantity: speech.quantity, unit: speech.unit, costMicros: speech.costMicros });
t = Date.now();
const heard = await harness.invoke("stt", {
  binding: sttBinding,
  attachment: { id: "live-audio-1", modality: "audio", mime: speech.mime ?? "audio/wav", url: speech.url, name: "speech.wav" },
  runId: "live-stt-1",
  budget: { maxCostUsd: 0.05 },
});
record("transcription", { model: heard.model, wallMs: Date.now() - t, quantity: heard.quantity, unit: heard.unit, costMicros: heard.costMicros });
console.log(`  heard: ${String(heard.text).slice(0, 120)}`);

// 4. Submit and return, then resume from the journal: one submit, one charge.
const detached = await harness.invoke("image", { prompt: "a blue mug on a wooden desk", wait: false, runId: "live-detached-1" });
console.log(`  submitted ${String(detached.status)} · ${String(detached.job?.statusUrl)}`);
t = Date.now();
const resumed = await harness.invoke("image", { prompt: "a blue mug on a wooden desk", runId: "live-detached-1" });
record("resume", { model: resumed.model, wallMs: Date.now() - t, quantity: resumed.quantity, unit: resumed.unit, costMicros: resumed.costMicros });

// 5. A flat-priced clip, then understanding of the clip fal just made (a fal-hosted url,
//    which is the only kind its understanding endpoint can fetch).
t = Date.now();
const clip = await harness.invoke("video", { prompt: "a red kettle on a white table, slow push in", runId: "live-video-1", budget: { maxCostUsd: 0.10 } });
record("video", { model: clip.model, wallMs: Date.now() - t, quantity: clip.quantity, unit: clip.unit, costMicros: clip.costMicros });
if (clip.url === undefined) throw new Error("no clip url");
t = Date.now();
const seen = await harness.invoke("video_understanding", {
  prompt: "What is in this clip? One sentence.",
  attachment: { id: "live-clip-1", modality: "video", mime: clip.mime ?? "video/mp4", url: clip.url, name: "clip.mp4" },
  runId: "live-vu-1",
  budget: { maxCostUsd: 0.05 },
});
record("video understanding", { model: seen.model, wallMs: Date.now() - t, quantity: seen.quantity, unit: seen.unit, costMicros: seen.costMicros });
console.log(`  says: ${String(seen.text).slice(0, 200)}`);

const usage = await harness.usage();
console.log(`\njournal ${usage.runs} runs · units ${JSON.stringify(usage.units)} · $${(usage.costMicros / 1e6).toFixed(5)}`);
console.log(`spent $${(spent / 1e6).toFixed(5)} of a $${cap} cap · ${rows.length} calls`);
harness.close?.();
