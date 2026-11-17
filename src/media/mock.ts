import { HarnessError } from "../errors.ts";
import type { Attachment, MediaCapabilities, MediaProvider, MediaResult, VideoMode } from "../types.ts";
import { sha256Hex } from "../util/canonical.ts";
import { mimeFromMagic } from "./attachments.ts";
import type { ModelBinding } from "./bindings.ts";
import { DEFAULT_MEDIA_PRICING, imageCostMicroUsd, speechCostMicroUsd, type MediaPricing } from "./pricing.ts";
import { encodeGif } from "./gif.ts";
import { encodePng } from "./png.ts";
import { encodeWav, wavDurationMs } from "./wav.ts";

/**
 * A media provider that produces **real files** — a decodable PNG, a valid
 * RIFF/WAVE, a playable GIF89a — deterministically, with no network and no
 * native code. docs/MEDIA.md §10 invariant 6 exists so that a media test asserts
 * bytes; this provider is how that is possible offline.
 *
 * Determinism is per-instance and per-prompt: the same request yields the same
 * bytes, and therefore the same attachment id, so a test can hash the output and
 * a resumed run can recognise what it already paid for.
 */

export interface MockMediaOptions {
  name?: string;
  /**
   * Latency per call, in ms. A test that asserts a timeout or an abort needs a provider
   * that takes time, and a real vendor is the wrong way to get one.
   */
  latencyMs?: number;
  /** Fail call number `failOn` (1-based) with this message — a retry path needs one. */
  failOn?: number;
  /** Deterministic replacement for `Math.random()` in a test that wants a failure. */
  failWith?: string;
  pricing?: MediaPricing;
  /** Default 64×64. Small on purpose: base64 in a test should not be megabytes. */
  imageWidth?: number;
  imageHeight?: number;
  /** Default 8_000 Hz. */
  sampleRate?: number;
  /** Chars per second of speech, when deriving a duration from text. */
  charsPerSecond?: number;
}

export interface MockMediaProvider extends MediaProvider {
  /** The bytes this instance produced, by attachment id. */
  read(id: string): Uint8Array | undefined;
  /** Calls made to this instance — what a "did it generate twice?" test counts. */
  readonly calls: number;
}

const CAPABILITIES: MediaCapabilities = {
  image: true,
  video: true,
  videoUnderstanding: true,
  transcribe: true,
  speech: true,
};

/**
 * The fixed phrase `understandVideo` returns. It is deliberately not derived
 * from pixels: no decoder, no ffmpeg, nothing to be wrong about. What varies is
 * the attachment's own metadata, which is what a test can assert against.
 */
const VIDEO_DESCRIPTION = "a short clip with no audio track, described without decoding it";

/** docs/MEDIA.md §8: a clip usually bills a few seconds, so a missing duration is 5 s. */
const DEFAULT_VIDEO_MS = 5_000;

export function mockMediaProvider(options: MockMediaOptions = {}): MockMediaProvider {
  const name = options.name ?? "mock";
  const pricing = options.pricing ?? DEFAULT_MEDIA_PRICING;
  const sampleRate = options.sampleRate ?? 8_000;
  const charsPerSecond = options.charsPerSecond ?? 15;
  const blobs = new Map<string, Uint8Array>();
  // Injectable latency and a one-shot failure: a timeout, an abort or a retry path is
  // untestable against a provider that answers instantly, and the real vendor is the
  // wrong way to get a slow one.
  const gate = async (calls: number): Promise<void> => {
    if (options.latencyMs !== undefined && options.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.latencyMs));
    }
    if (options.failOn !== undefined && calls === options.failOn) {
      throw new HarnessError("media_provider_error", options.failWith ?? `mock: call ${String(calls)} failed on purpose`);
    }
  };
  let calls = 0;

  function remember(result: MediaResult, bytes: Uint8Array): MediaResult {
    blobs.set(result.id, bytes);
    return { ...result, bytes: bytes.length };
  }

  return {
    name,
    capabilities: CAPABILITIES,
    read(id: string) {
      return blobs.get(id);
    },
    get calls() {
      return calls;
    },

    async generateImage(req) {
      calls += 1;
      await gate(calls);
      const width = req.width ?? options.imageWidth ?? 64;
      const height = req.height ?? options.imageHeight ?? 64;
      const seed = seedOf(
        [
          "image",
          name,
          req.prompt,
          req.negativePrompt ?? "",
          String(width),
          String(height),
          String(req.seed ?? ""),
        ].join("\u0000"),
      );
      const bytes = encodePng({ width, height, rgba: paint(seed, width, height) });
      const id = contentId("image", bytes);
      return remember(
        {
          id,
          modality: "image",
          mime: "image/png",
          name: `${slug(req.prompt)}.png`,
          width,
          height,
          provider: name,
          model: "mock-png-v1",
          costMicroUsd: imageCostMicroUsd(1, pricing),
          prompt: req.prompt,
        },
        bytes,
      );
    },

    async generateVideo(req) {
      calls += 1;
      await gate(calls);
      const width = options.imageWidth ?? 64;
      const height = options.imageHeight ?? 64;
      const seconds = Math.max(0.2, Math.min(10, req.durationSec ?? 1));
      // A reference changes what the clip *is*: image-to-video animates a still,
      // video-to-video edits a clip (docs/MEDIA.md §6). Both are recorded, and
      // both change the bytes so the artifact id says which one happened.
      const mode: VideoMode =
        req.reference === undefined
          ? "text-to-video"
          : req.reference.modality === "video"
            ? "video-to-video"
            : "image-to-video";
      const seed = seedOf(
        ["video", name, req.prompt, String(seconds), req.aspect ?? "", mode, req.reference?.id ?? ""].join("\u0000"),
      );
      // Two frames of a four-colour palette: enough to be a real animation, and
      // the format the contract names for the mock's video output (a GIF).
      const palette: Array<[number, number, number]> = [
        [12, 16, 28],
        [232, 236, 244],
        [64, 120, 200],
        [200, 96, 64],
      ];
      const frames = [0, 1].map((index) => ({
        indices: indicesFor(seed + index * 977, width, height, palette.length),
        delayMs: Math.round((seconds * 1000) / 2),
      }));
      const bytes = encodeGif({ width, height, palette, frames });
      const id = contentId("gif", bytes);
      return remember(
        {
          id,
          modality: "image",
          mime: "image/gif",
          name: `${slug(req.prompt)}.gif`,
          width,
          height,
          duration_ms: Math.round(seconds * 1000),
          provider: name,
          model: "mock-gif-v1",
          costMicroUsd: Math.round(seconds * pricing.videoMicroUsdPerSecond),
          prompt: req.prompt,
          mode,
        },
        bytes,
      );
    },

    /**
     * Deterministic video understanding: the clip is never decoded, so the text
     * is its metadata plus one fixed phrase, and the duration is the clip's own.
     * Cost is priced by the caller (the harness) per second of that duration,
     * at §8's 2,000 µ$/s — the same table this provider uses for its media.
     */
    async understandVideo(req) {
      calls += 1;
      const { attachment } = req;
      const durationMs =
        attachment.duration_ms !== undefined && attachment.duration_ms > 0 ? attachment.duration_ms : DEFAULT_VIDEO_MS;
      const label = attachment.name ?? attachment.id;
      const seconds = (durationMs / 1000).toFixed(1);
      const detailed = req.detailed === true ? " Detailed pass: frame-by-frame, no audio track." : "";
      return {
        text: `${label} is ${VIDEO_DESCRIPTION}. It is ${seconds} s of ${attachment.mime}.${detailed}`,
        durationMs,
      };
    },

    async transcribe(req) {
      calls += 1;
      await gate(calls);
      const durationMs = req.attachment.duration_ms ?? 1_000;
      return {
        text: `mock transcript of ${req.attachment.name ?? req.attachment.id} (${String(durationMs)} ms)`,
        durationMs,
      };
    },

    async speak(req) {
      calls += 1;
      await gate(calls);
      const seconds = Math.max(0.2, req.text.length / charsPerSecond);
      const samples = new Float32Array(Math.max(1, Math.round(seconds * sampleRate)));
      const seed = seedOf(["speech", name, req.text, req.voice ?? ""].join("\u0000"));
      const random = prng(seed);
      let phase = 0;
      for (let i = 0; i < samples.length; i += 1) {
        // A slow wobble around a formant-ish frequency: it is not speech, but it
        // is a real waveform a decoder and a spectrogram will both accept.
        const t = i / sampleRate;
        const frequency = 180 + 40 * Math.sin(2 * Math.PI * 1.5 * t) + random() * 6;
        phase += (2 * Math.PI * frequency) / sampleRate;
        const envelope = Math.min(1, i / (sampleRate * 0.02)) * Math.min(1, (samples.length - i) / (sampleRate * 0.02));
        samples[i] = 0.25 * envelope * Math.sin(phase);
      }
      const bytes = encodeWav({ samples, sampleRate });
      const id = contentId("wav", bytes);
      const result = remember(
        {
          id,
          modality: "audio",
          mime: "audio/wav",
          name: `${slug(req.text.slice(0, 24))}.wav`,
          duration_ms: wavDurationMs(samples.length, sampleRate),
          provider: name,
          model: "mock-wav-v1",
          costMicroUsd: speechCostMicroUsd(req.text.length, pricing),
          prompt: req.text,
        },
        bytes,
      );
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// The mock, as a binding table — so "any model, any modality" is testable offline
// ---------------------------------------------------------------------------

/**
 * The five capabilities as bindings (`MODEL_BINDINGS.md` §7). `mock://` is the one
 * scheme `invokeBinding` never dials: `mockBindingFetch` answers it in-process, so
 * the real executor runs with no socket, no key and no timer.
 */
export function mockBindings(pricing: MediaPricing = DEFAULT_MEDIA_PRICING): ModelBinding[] {
  const shared = { provider: "mock", transport: "sync" as const, auth: { header: "", scheme: "", env: "" } };
  const fields = {
    prompt: "prompt",
    video_url: "video_url",
    image_url: "image_url",
    audio_url: "audio_url",
    duration: "duration",
    aspect: "aspect",
    detailed: "detailed",
  };
  return [
    {
      ...shared,
      capability: "image",
      model: "mock-png-v1",
      endpoint: "mock://local/image",
      fields: { prompt: fields.prompt, image_url: fields.image_url },
      result_paths: ["images.0.url"],
      unit: "image",
      price_micros_per_unit: pricing.imageMicroUsd,
    },
    {
      ...shared,
      capability: "video",
      model: "mock-gif-v1",
      // Queue on purpose: the mock is how CI and a first run touch the poll path, and
      // the poll path is where the real bugs were (a ~50 s ceiling nobody could see).
      // `--detach`, `pending` and a resume all work offline because of this line.
      transport: "queue",
      endpoint: "mock://queue/video",
      fields,
      result_paths: ["video.url"],
      unit: "second",
      price_micros_per_unit: pricing.videoMicroUsdPerSecond,
    },
    {
      ...shared,
      capability: "video_understanding",
      model: "mock-video-understanding-v1",
      endpoint: "mock://local/video_understanding",
      fields: { prompt: fields.prompt, video_url: fields.video_url, detailed: fields.detailed },
      result_paths: ["output", "text"],
      unit: "second",
      price_micros_per_unit: pricing.videoUnderstandingMicroUsdPerSecond,
    },
    {
      ...shared,
      capability: "stt",
      model: "mock-stt-v1",
      endpoint: "mock://local/stt",
      fields: { audio_url: fields.audio_url },
      result_paths: ["text"],
      unit: "minute",
      price_micros_per_unit: pricing.transcriptionMicroUsdPerMinute,
    },
    {
      ...shared,
      capability: "tts",
      model: "mock-wav-v1",
      endpoint: "mock://local/tts",
      fields: { prompt: "text" },
      result_paths: ["audio.url"],
      unit: "kchar",
      price_micros_per_unit: pricing.speechMicroUsdPerKChar,
    },
  ];
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * A `fetch` that speaks to this provider, so the mock is a vendor like any other:
 * `POST mock://local/<capability>` answers the documented shape, `GET
 * mock://artifact/<id>` the bytes. It reads the *body* the executor built, so a
 * wrong field name fails offline exactly as it would online.
 */
export function mockBindingFetch(
  provider: MockMediaProvider,
  attachments: readonly Attachment[] = [],
): typeof fetch {
  const byUrl = new Map<string, Attachment>();
  for (const attachment of attachments) {
    if (attachment.url !== undefined) byUrl.set(attachment.url, attachment);
  }
  const json = (value: unknown): Response =>
    new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

  const handle = async (url: string, init?: RequestInit): Promise<Response> => {
    const artifact = /^mock:\/\/artifact\/(.+)$/.exec(url);
    if (artifact !== null) {
      const bytes = provider.read(artifact[1] as string);
      if (bytes === undefined) return new Response("no such artifact", { status: 404 });
      return new Response(bytes, {
        status: 200,
        headers: { "content-type": mimeFromMagic(bytes) ?? "application/octet-stream" },
      });
    }
    // A mock queue: submit answers a job, the status is COMPLETED at once, and the
    // response is the same body the sync endpoint returns. `mock://jobs/<id>` keeps
    // the id in the url so a resumed run can be told apart from a fresh one.
    if (url.startsWith("mock://queue/")) {
      // The capability is the first segment; what follows is the job path.
      const capability = url.slice("mock://queue/".length).split("/")[0] ?? "";
      const jobId = `mock_job_${capability}`;
      if (init?.method === "POST") {
        return json({
          request_id: jobId,
          status_url: `mock://queue/${capability}/requests/${jobId}/status`,
          response_url: `mock://queue/${capability}/requests/${jobId}`,
        });
      }
      if (url.endsWith("/status")) return json({ status: "COMPLETED" });
      const local = (async (): Promise<Response> => handle(`mock://local/${capability}`, init))();
      return await local;
    }
    if (!url.startsWith("mock://local/")) return new Response(`mock: unknown endpoint ${url}`, { status: 404 });

    const capability = url.slice("mock://local/".length);
    const body = typeof init?.body === "string" ? asRecord(JSON.parse(init.body) as unknown) : {};
    const prompt = asText(body["prompt"]);
    const artifactUrl = (id: string): string => `mock://artifact/${id}`;
    const attachmentAt = (field: string): Attachment | undefined => {
      const value = asText(body[field]);
      return value === undefined ? undefined : byUrl.get(value);
    };

    if (capability === "image") {
      const size = asRecord(body["image_size"]);
      const width = typeof size["width"] === "number" ? size["width"] : undefined;
      const height = typeof size["height"] === "number" ? size["height"] : undefined;
      const result = await provider.generateImage({
        prompt: prompt ?? "",
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
      });
      return json({ images: [{ url: artifactUrl(result.id), width: result.width, height: result.height }] });
    }

    if (capability === "video") {
      const reference = attachmentAt("video_url") ?? attachmentAt("image_url");
      const seconds = Number(body["duration"]);
      const result = await provider.generateVideo({
        prompt: prompt ?? "",
        ...(Number.isFinite(seconds) && seconds > 0 ? { durationSec: seconds } : {}),
        ...(asText(body["aspect"]) === undefined ? {} : { aspect: asText(body["aspect"]) as "16:9" | "9:16" | "1:1" }),
        ...(reference === undefined ? {} : { reference }),
      });
      return json({ video: { url: artifactUrl(result.id), duration: (result.duration_ms ?? 0) / 1000 } });
    }

    if (capability === "video_understanding") {
      const attachment = attachmentAt("video_url");
      if (attachment === undefined) return new Response("mock: no clip at that url", { status: 404 });
      const understanding = await provider.understandVideo({
        attachment,
        prompt: prompt ?? "",
        ...(body["detailed"] === true ? { detailed: true } : {}),
      });
      return json({ output: understanding.text, duration: understanding.durationMs / 1000 });
    }

    if (capability === "stt") {
      const attachment = attachmentAt("audio_url");
      if (attachment === undefined) return new Response("mock: no audio at that url", { status: 404 });
      const transcription = await provider.transcribe({ attachment });
      return json({ text: transcription.text, duration: transcription.durationMs / 1000 });
    }

    if (capability === "tts") {
      const result = await provider.speak({ text: prompt ?? "" });
      return json({ audio: { url: artifactUrl(result.id), duration: (result.duration_ms ?? 0) / 1000 } });
    }

    return new Response(`mock: no capability '${capability}'`, { status: 404 });
  };

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return await handle(url, init);
  };
  return fetchImpl as typeof fetch;
}

/** Ids are content-addressed, so "same prompt ⇒ same bytes ⇒ same id". */
function contentId(_kind: string, bytes: Uint8Array): string {
  return `att_${sha256Hex(bytes).slice(0, 12)}`;
}

function seedOf(text: string): number {
  return Number.parseInt(sha256Hex(text).slice(0, 8), 16) >>> 0;
}

/** xorshift32: deterministic, tiny, and good enough for a test pattern. */
function prng(seed: number): () => number {
  let state = seed === 0 ? 0x9e3779b9 : seed;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function paint(seed: number, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const random = prng(seed);
  const hue = seed & 0xff;
  const accent = (seed >>> 8) & 0xff;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const band = ((x + y * 2) >> 3) & 1;
      const noise = Math.floor(random() * 24);
      rgba[offset] = Math.min(255, (band === 1 ? accent : hue) + noise);
      rgba[offset + 1] = Math.min(255, (band === 1 ? hue : accent) + noise);
      rgba[offset + 2] = Math.min(255, ((seed >>> 16) & 0xff) + noise);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

function indicesFor(seed: number, width: number, height: number, colours: number): Uint8Array {
  const indices = new Uint8Array(width * height);
  const random = prng(seed);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const band = ((x * 3 + y) >> 4) % colours;
      indices[y * width + x] = random() > 0.85 ? (band + 1) % colours : band;
    }
  }
  return indices;
}

function slug(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return cleaned === "" ? "media" : cleaned;
}
