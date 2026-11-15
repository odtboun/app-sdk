import { HarnessError } from "../errors.ts";
import type {
  Attachment,
  BlobStore,
  MediaProvider,
  MediaResult,
  Modality,
  Tool,
  ToolCtx,
  Transcription,
} from "../types.ts";
import { sha256Hex } from "../util/canonical.ts";
import { DEFAULT_MEDIA_PRICING, transcriptionCostMicroUsd, type MediaPricing } from "./pricing.ts";

/**
 * The four media tools, and the reason they are tools.
 *
 * Binary out is a *side effect*: it costs money, it cannot be undone, and a
 * resumed run must not pay for it twice. So it happens inside a journaled step,
 * under a `reconcilable` mode, with the artifact recorded before the step result
 * — which is the same crash discipline the booking example uses for a seat.
 *
 * Declarations are not here: they live in `tools/*.yaml` like every other tool,
 * so the schema the model sees is a file the app owns. This module only supplies
 * the handlers and the shapes they return.
 */

export const MEDIA_TOOLS = ["generate_image", "generate_video", "transcribe", "speak"] as const;

export type MediaToolName = (typeof MEDIA_TOOLS)[number];

/**
 * The harness's own video-understanding step (docs/MEDIA.md §5, route two).
 *
 * It is **not** a declared tool: the model never calls it, the harness does, once
 * per video attachment. But its result is journaled like a tool result and it
 * costs money like one, so it goes through the same provenance path — which is
 * what makes a resumed run replay the description instead of buying it again.
 */
export const VIDEO_DESCRIBE = "video.describe";

/** Results that carry media cost, whether a model or the harness produced them. */
const PROVENANCE_TOOLS: readonly string[] = [...MEDIA_TOOLS, VIDEO_DESCRIBE];

export function isMediaTool(name: string | undefined): name is MediaToolName | typeof VIDEO_DESCRIBE {
  return name !== undefined && PROVENANCE_TOOLS.includes(name);
}

export interface MediaToolOptions {
  provider: MediaProvider;
  /**
   * Where an artifact is recorded so a resumed run replays it instead of paying
   * again. Without one, generation is still journaled but reconciliation has
   * nothing to find, and the run re-executes — see the note in `reconcile`.
   */
  blobs?: BlobStore;
  pricing?: MediaPricing;
}

/** What `transcribe` returns. A transcript is text, so it is not an attachment. */
export interface TranscriptionOutput extends Transcription {
  provider: string;
  model: string;
  costMicroUsd: number;
  media: { id: string; modality: Modality; mime: string };
}

/**
 * The provenance a run records for one media tool result, or null when the
 * output is not one of ours. The harness uses this for the `media.generated`
 * event, the artifact list and the media cost — one place, so a fifth media tool
 * cannot forget to account for itself.
 */
export interface MediaProvenance {
  id: string;
  modality: Modality;
  mime: string;
  provider: string;
  model: string;
  costMicroUsd: number;
  tool: string;
  /** Present when the tool produced a piece of media rather than a transcript. */
  artifact: MediaResult | null;
}

/** Deterministic per (run, step, tool, args): the same call yields the same id. */
export function artifactId(idempotencyKey: string): string {
  return `att_${sha256Hex(`media:${idempotencyKey}`).slice(0, 12)}`;
}

const META_SUFFIX = ".meta.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMediaResult(value: unknown): value is MediaResult {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    typeof value["mime"] === "string" &&
    typeof value["modality"] === "string" &&
    typeof value["provider"] === "string" &&
    typeof value["model"] === "string" &&
    typeof value["costMicroUsd"] === "number"
  );
}

export function mediaProvenance(tool: string | undefined, output: unknown): MediaProvenance | null {
  if (!isMediaTool(tool) || !isRecord(output)) return null;

  if (isMediaResult(output)) {
    return {
      id: output.id,
      modality: output.modality,
      mime: output.mime,
      provider: output.provider,
      model: output.model,
      costMicroUsd: output.costMicroUsd,
      tool,
      artifact: output,
    };
  }

  const media = output["media"];
  if (
    isRecord(media) &&
    typeof media["id"] === "string" &&
    typeof media["mime"] === "string" &&
    typeof media["modality"] === "string" &&
    typeof output["provider"] === "string" &&
    typeof output["model"] === "string" &&
    typeof output["costMicroUsd"] === "number"
  ) {
    return {
      id: media["id"],
      modality: media["modality"] as Modality,
      mime: media["mime"],
      provider: output["provider"],
      model: output["model"],
      costMicroUsd: output["costMicroUsd"],
      tool,
      artifact: null,
    };
  }

  return null;
}

export function mediaToolHandlers(options: MediaToolOptions): Tool[] {
  const provider = options.provider;
  const pricing = options.pricing ?? DEFAULT_MEDIA_PRICING;
  const blobs = options.blobs;

  const encoder = new TextEncoder();

  /**
   * Record the outcome before returning it, so a crash between the side effect
   * and the step record leaves something to reconcile against. A provider that
   * cannot hand over bytes (a hosted API behind a URL) still gets its metadata
   * written; only the bytes are missing, and only regeneration can supply those.
   */
  const persist = async (key: string, output: unknown, bytes?: Uint8Array): Promise<string> => {
    const id = artifactId(key);
    if (blobs?.put !== undefined) {
      if (bytes !== undefined) await blobs.put(id, bytes);
      await blobs.put(`${id}${META_SUFFIX}`, encoder.encode(JSON.stringify(output)));
    }
    return id;
  };

  const lookup = async (key: string): Promise<unknown | undefined> => {
    if (blobs === undefined) return undefined;
    const stored = await blobs.get(`${artifactId(key)}${META_SUFFIX}`);
    if (stored === undefined) return undefined;
    try {
      return JSON.parse(Buffer.from(stored).toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  };

  const providerRead = (): ((id: string) => Uint8Array | undefined) | undefined => {
    const candidate = (provider as MediaProvider & { read?: (id: string) => Uint8Array | undefined }).read;
    return typeof candidate === "function" ? candidate.bind(provider) : undefined;
  };

  const attachmentById = (ctx: ToolCtx, id: unknown): Attachment => {
    if (typeof id !== "string" || id.trim() === "") {
      throw new HarnessError("media_invalid", "attachment_id must be a non-empty string", { arguments: id });
    }
    const found = (ctx.attachments ?? []).find((a) => a.id === id);
    if (found === undefined) {
      const known = (ctx.attachments ?? []).map((a) => a.id);
      throw new HarnessError(
        "media_invalid",
        `no attachment '${id}' in this run${known.length === 0 ? " (it has none — pass attachments to run())" : ` (${known.join(", ")})`}`,
        { id },
      );
    }
    return found;
  };

  return [
    {
      name: "generate_image",
      description: "Generate an image from a text prompt. Returns an attachment you can show or feed back in.",
      mode: "reconcilable",
      schema: {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, description: "what to draw, in words" },
          width: { type: "integer", minimum: 16, maximum: 2048, description: "pixels, provider default if omitted" },
          height: { type: "integer", minimum: 16, maximum: 2048, description: "pixels, provider default if omitted" },
          negative_prompt: { type: "string", description: "what to avoid" },
          seed: { type: "integer", minimum: 0, description: "repeat a previous image exactly" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      async reconcile(key) {
        return await lookup(key);
      },
      async run(args, ctx) {
        const input = args as { prompt: string; width?: number; height?: number; negative_prompt?: string; seed?: number };
        const result = await provider.generateImage({
          prompt: input.prompt,
          ...(input.width === undefined ? {} : { width: input.width }),
          ...(input.height === undefined ? {} : { height: input.height }),
          ...(input.negative_prompt === undefined ? {} : { negativePrompt: input.negative_prompt }),
          ...(input.seed === undefined ? {} : { seed: input.seed }),
        });
        const id = artifactId(ctx.idempotencyKey);
        const artifact: MediaResult = { ...result, id };
        const read = providerRead();
        await persist(ctx.idempotencyKey, artifact, read?.(result.id));
        return artifact;
      },
    },
    {
      name: "generate_video",
      description:
        "Generate a short silent clip from a text prompt. Pass reference_id to animate an image or edit a video. Returns an attachment.",
      mode: "reconcilable",
      schema: {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, description: "what happens in the clip" },
          duration_sec: { type: "number", minimum: 1, maximum: 10, description: "seconds of footage" },
          aspect: { type: "string", enum: ["16:9", "9:16", "1:1"], description: "frame shape" },
          reference_id: {
            type: "string",
            description:
              "id of an image attachment to animate (image-to-video) or a video attachment to edit (video-to-video)",
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      async reconcile(key) {
        return await lookup(key);
      },
      async run(args, ctx) {
        const input = args as { prompt: string; duration_sec?: number; aspect?: "16:9" | "9:16" | "1:1"; reference_id?: string };
        const reference = input.reference_id === undefined ? undefined : attachmentById(ctx, input.reference_id);
        if (reference !== undefined && reference.modality === "audio") {
          // Image-to-video and video-to-video are the two shapes that exist
          // (docs/MEDIA.md §6); an audio reference is a mistake, not a fallback.
          throw new HarnessError(
            "media_invalid",
            `reference '${reference.id}' is ${reference.modality} input; generate_video animates an image or edits a video`,
            { id: reference.id, modality: reference.modality },
          );
        }
        const result = await provider.generateVideo({
          prompt: input.prompt,
          ...(input.duration_sec === undefined ? {} : { durationSec: input.duration_sec }),
          ...(input.aspect === undefined ? {} : { aspect: input.aspect }),
          ...(reference === undefined ? {} : { reference }),
        });
        const id = artifactId(ctx.idempotencyKey);
        const artifact: MediaResult = { ...result, id };
        const read = providerRead();
        await persist(ctx.idempotencyKey, artifact, read?.(result.id));
        return artifact;
      },
    },
    {
      name: "transcribe",
      description: "Transcribe an audio attachment to text. Returns the text and how long the audio was.",
      mode: "reconcilable",
      schema: {
        type: "object",
        properties: {
          attachment_id: { type: "string", description: "id of an audio attachment in this run" },
        },
        required: ["attachment_id"],
        additionalProperties: false,
      },
      async reconcile(key) {
        return await lookup(key);
      },
      async run(args, ctx) {
        const input = args as { attachment_id: string };
        const attachment = attachmentById(ctx, input.attachment_id);
        if (attachment.modality !== "audio") {
          throw new HarnessError(
            "media_invalid",
            `'${attachment.id}' is ${attachment.modality} input, not audio; transcribe needs an audio attachment`,
            { id: attachment.id, modality: attachment.modality },
          );
        }
        const transcription = await provider.transcribe({ attachment });
        const output: TranscriptionOutput = {
          text: transcription.text,
          durationMs: transcription.durationMs,
          provider: provider.name,
          model: "transcribe",
          costMicroUsd: transcriptionCostMicroUsd(transcription.durationMs, pricing),
          media: { id: attachment.id, modality: attachment.modality, mime: attachment.mime },
        };
        await persist(ctx.idempotencyKey, output);
        return output;
      },
    },
    {
      name: "speak",
      description: "Synthesise speech from text. Returns an audio attachment to play.",
      mode: "reconcilable",
      schema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, description: "what to say" },
          voice: { type: "string", description: "a provider voice name" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      async reconcile(key) {
        return await lookup(key);
      },
      async run(args, ctx) {
        const input = args as { text: string; voice?: string };
        const result = await provider.speak({
          text: input.text,
          ...(input.voice === undefined ? {} : { voice: input.voice }),
        });
        const id = artifactId(ctx.idempotencyKey);
        const artifact: MediaResult = { ...result, id };
        const read = providerRead();
        await persist(ctx.idempotencyKey, artifact, read?.(result.id));
        return artifact;
      },
    },
  ];
}
