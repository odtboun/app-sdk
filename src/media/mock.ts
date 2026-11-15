import type { MediaCapabilities, MediaProvider, MediaResult, VideoMode } from "../types.ts";
import { sha256Hex } from "../util/canonical.ts";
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
      const durationMs = req.attachment.duration_ms ?? 1_000;
      return {
        text: `mock transcript of ${req.attachment.name ?? req.attachment.id} (${String(durationMs)} ms)`,
        durationMs,
      };
    },

    async speak(req) {
      calls += 1;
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
