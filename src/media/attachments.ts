import { HarnessError } from "../errors.ts";
import type { Attachment, ChatRequest, MediaInputCapabilities, MediaLimits, Modality } from "../types.ts";

/**
 * Attachments at the boundary: the mime allowlist, the limits, the tail block's
 * canonical payload, and the fail-closed check an adapter runs *before* it sends
 * anything.
 *
 * Everything here is a pure function of the attachment metadata. That is the
 * point: the tail block is the only place an attachment is described to a model,
 * and it must hash the same on every machine.
 */

/** docs/MEDIA.md §7. A mime outside this table is `media_invalid`, not a guess. */
export const MIME_ALLOWLIST: Record<Modality, readonly string[]> = {
  image: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  audio: ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg"],
  video: ["video/mp4", "video/webm"],
};

export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  maxAttachments: 8,
  maxBytesPerAttachment: 20 * 1024 * 1024,
  maxBytesTotal: 64 * 1024 * 1024,
};

const MODALITIES: readonly Modality[] = ["image", "audio", "video"];

function isModality(value: unknown): value is Modality {
  return typeof value === "string" && (MODALITIES as readonly string[]).includes(value);
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The boundary check. Runs before a run starts, never mid-run, so a caller
 * cannot pay for three steps and then discover the fourth attachment is 30 MB.
 */
export function validateAttachments(
  attachments: readonly Attachment[],
  limits: MediaLimits = DEFAULT_MEDIA_LIMITS,
): void {
  if (attachments.length > limits.maxAttachments) {
    throw new HarnessError(
      "media_invalid",
      `${String(attachments.length)} attachments in one run; the limit is ${String(limits.maxAttachments)} (docs/MEDIA.md §7)`,
      { count: attachments.length, limit: limits.maxAttachments },
    );
  }

  let total = 0;
  for (const attachment of attachments) {
    if (typeof attachment.id !== "string" || attachment.id.trim() === "") {
      throw new HarnessError("media_invalid", "an attachment needs a non-empty id", { attachment });
    }
    if (!isModality(attachment.modality)) {
      throw new HarnessError(
        "media_invalid",
        `unknown modality '${String(attachment.modality)}' (expected image, audio or video)`,
        { id: attachment.id },
      );
    }
    const allowed = MIME_ALLOWLIST[attachment.modality];
    if (typeof attachment.mime !== "string" || !allowed.includes(attachment.mime)) {
      throw new HarnessError(
        "media_invalid",
        `mime '${String(attachment.mime)}' is not allowed for a ${attachment.modality}. Allowed: ${allowed.join(", ")}`,
        { id: attachment.id, mime: attachment.mime, modality: attachment.modality },
      );
    }
    if (attachment.bytes !== undefined) {
      if (!Number.isFinite(attachment.bytes) || attachment.bytes < 0) {
        throw new HarnessError("media_invalid", `attachment '${attachment.id}' has a bad byte count`, {
          id: attachment.id,
        });
      }
      if (attachment.bytes > limits.maxBytesPerAttachment) {
        throw new HarnessError(
          "media_too_large",
          `attachment '${attachment.id}' is ${mb(attachment.bytes)}; the limit is ${mb(limits.maxBytesPerAttachment)}`,
          { id: attachment.id, bytes: attachment.bytes, limit: limits.maxBytesPerAttachment },
        );
      }
      total += attachment.bytes;
    }
  }

  if (total > limits.maxBytesTotal) {
    throw new HarnessError(
      "media_too_large",
      `${mb(total)} of attachments in one run; the limit is ${mb(limits.maxBytesTotal)}`,
      { bytes: total, limit: limits.maxBytesTotal },
    );
  }
}

/**
 * What the tail block prints: the metadata, canonical-JSON, sorted keys, no
 * whitespace. `name` is deliberately absent — it is the block's heading, and
 * repeating it would print the filename twice.
 */
export function attachmentMeta(attachment: Attachment): Record<string, unknown> {
  return {
    id: attachment.id,
    modality: attachment.modality,
    mime: attachment.mime,
    ...(attachment.bytes === undefined ? {} : { bytes: attachment.bytes }),
    ...(attachment.width === undefined ? {} : { width: attachment.width }),
    ...(attachment.height === undefined ? {} : { height: attachment.height }),
    ...(attachment.duration_ms === undefined ? {} : { duration_ms: attachment.duration_ms }),
    ...(attachment.url === undefined ? {} : { url: attachment.url }),
  };
}

/**
 * The heading: `name`, falling back to the id.
 *
 * A name comes from an upload, so it is untrusted text that lands verbatim in the tail.
 * Newlines would let it open a new section — `# System`, or another attachment block —
 * and control characters would corrupt the line. The runtime does the same thing in
 * `attachment::sanitize_name`, and the two must agree or the same attachment renders two
 * different tails.
 */
export function attachmentTitle(attachment: Attachment): string {
  const name = attachment.name
    ?.replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return name === undefined || name === "" ? attachment.id : name;
}

/**
 * Fail closed, before the fetch, naming both the modality and the provider. A
 * downgrade to text-only would be a silent wrong answer, which is worse than an
 * error a caller can see and branch on.
 */
export function assertMediaInput(
  provider: string,
  capabilities: MediaInputCapabilities | undefined,
  attachment: Attachment,
): void {
  const accepted = capabilities !== undefined && capabilities[attachment.modality] === true;
  if (accepted) return;

  const hint =
    attachment.modality === "video"
      ? " No text provider accepts video: configure `frameExtractor(attachment) => Attachment[]` to convert the clip into image attachments."
      : " Pass a provider that accepts it, or send the metadata only.";
  throw new HarnessError(
    "media_unsupported",
    `${attachment.modality} input is not supported by ${provider}; refusing before the request.${hint}`,
    { provider, modality: attachment.modality, mime: attachment.mime, id: attachment.id },
  );
}

/** A content part's `ref` must resolve inside this request, or it is a bug. */
export function findAttachment(req: ChatRequest, ref: string): Attachment {
  const found = (req.attachments ?? []).find((a) => a.id === ref);
  if (found === undefined) {
    const known = (req.attachments ?? []).map((a) => a.id);
    throw new HarnessError(
      "media_invalid",
      `content part references '${ref}', which is not among this request's attachments${
        known.length === 0 ? " (the request has none)" : ` (${known.join(", ")})`
      }`,
      { ref },
    );
  }
  return found;
}

/** The bytes for an attachment, when a blob store has them. */
export async function attachmentBytes(req: ChatRequest, attachment: Attachment): Promise<Uint8Array | undefined> {
  const store = req.blobs;
  if (store === undefined) return undefined;
  return await store.get(attachment.id);
}

/** Inline bytes or a typed error; never a `data:` URL filled with 0 bytes. */
export async function requireAttachmentBytes(req: ChatRequest, attachment: Attachment): Promise<Uint8Array> {
  const bytes = await attachmentBytes(req, attachment);
  if (bytes === undefined || bytes.length === 0) {
    throw new HarnessError(
      "media_invalid",
      `${attachment.modality} '${attachment.id}' needs inline bytes, but ${req.blobs === undefined ? "no blob store was configured" : "the blob store had nothing under that id"}. Pass \`blobs\` with the attachment bytes, or set \`url\` on the attachment.`,
      { id: attachment.id, modality: attachment.modality },
    );
  }
  return bytes;
}

export function base64Of(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function dataUrlFor(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${base64Of(bytes)}`;
}

/**
 * The OpenAI audio part wants a *format name*, not a mime. Only the two it
 * documents are mapped; anything else fails closed rather than being sent as a
 * label the API will reject.
 */
export function openAiAudioFormat(mime: string): "wav" | "mp3" {
  if (mime === "audio/wav") return "wav";
  if (mime === "audio/mpeg") return "mp3";
  throw new HarnessError(
    "media_unsupported",
    `openai accepts audio/wav and audio/mpeg only (got '${mime}'); refusing before the request.`,
    { mime },
  );
}

// ---------------------------------------------------------------------------
// Sniffing, for the CLI: a `--image` flag should not need a mime type typed by
// hand, and an extension is a hint, not evidence.
// ---------------------------------------------------------------------------

const BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".webm": "video/webm",
};

export function mimeFromExtension(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return undefined;
  return BY_EXTENSION[path.slice(dot).toLowerCase()];
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

/** Magic bytes win over an extension whenever the two disagree. */
export function mimeFromMagic(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes.length > 11 &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.length > 11 && String.fromCharCode(...bytes.subarray(8, 12)) === "WAVE") {
    return "audio/wav";
  }
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return "audio/ogg";
  if (startsWith(bytes, [0x49, 0x44, 0x33]) || startsWith(bytes, [0xff, 0xfb]) || startsWith(bytes, [0xff, 0xf3])) {
    return "audio/mpeg";
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (bytes.length > 11 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    // A .mp4 carrying an audio-only brand is audio input, not a clip.
    return brand.startsWith("M4A") || brand.startsWith("mp4a") ? "audio/mp4" : "video/mp4";
  }
  return undefined;
}

/**
 * Duration of an MP4 by walking to `moov/mvhd`, the one box that carries it.
 *
 * Same spirit as `imageSize`: a header field, not decoding. Undefined is a
 * legitimate answer — WebM, a fragmented file, a truncated download — and the
 * caller falls back to docs/MEDIA.md §8's 5 s, which errs high rather than
 * billing a clip at zero.
 */
export function mp4DurationMs(bytes: Uint8Array): number | undefined {
  if (bytes.length < 16) return undefined;

  const mvhd = (start: number, end: number): number | undefined => {
    const limit = Math.min(end, bytes.length);
    for (let offset = start; offset + 16 <= limit; ) {
      const size = u32be(bytes, offset);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (size < 8) return undefined;
      if (type === "mvhd") return readMvhd(offset);
      offset += size;
    }
    return undefined;
  };

  const readMvhd = (offset: number): number | undefined => {
    // Box header (8) + version/flags (4) + creation (4|8) + modification (4|8),
    // then timescale and duration.
    const version = bytes[offset + 8] as number;
    if (version === 1) {
      if (offset + 44 > bytes.length) return undefined;
      const timescale = u32be(bytes, offset + 28);
      const high = u32be(bytes, offset + 32);
      const low = u32be(bytes, offset + 36);
      if (timescale === 0) return undefined;
      return Math.round(((high * 0x1_0000_0000 + low) / timescale) * 1000);
    }
    if (offset + 28 > bytes.length) return undefined;
    const timescale = u32be(bytes, offset + 20);
    const duration = u32be(bytes, offset + 24);
    if (timescale === 0) return undefined;
    return Math.round((duration / timescale) * 1000);
  };

  for (let offset = 0; offset + 8 <= bytes.length; ) {
    const size = u32be(bytes, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    // A 64-bit box size is legal but not something this reader chases.
    if (size < 8) return undefined;
    const end = offset + size;
    if (type === "moov") return mvhd(offset + 8, end);
    if (type === "mvhd") return readMvhd(offset);
    offset = end;
  }
  return undefined;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number);
}

function u16le(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset + 1] as number) << 8) | (bytes[offset] as number);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) << 24) |
    ((bytes[offset + 1] as number) << 16) |
    ((bytes[offset + 2] as number) << 8) |
    (bytes[offset + 3] as number)
  ) >>> 0;
}

/**
 * Dimensions when they are cheap to read (PNG, GIF, JPEG, WebP). Undefined is a
 * legitimate answer: the metadata is advisory, the allowlist and the limits are
 * what get enforced.
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) {
    if (bytes.length < 24) return undefined;
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46])) {
    if (bytes.length < 10) return undefined;
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (startsWith(bytes, [0xff, 0xd8])) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1] as number;
      const length = u16be(bytes, offset + 2);
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7) };
      }
      if (length < 2) return undefined;
      offset += 2 + length;
    }
    return undefined;
  }
  if (bytes.length > 30 && String.fromCharCode(...bytes.subarray(12, 16)) === "VP8X") {
    const width = 1 + ((bytes[24] as number) | ((bytes[25] as number) << 8) | ((bytes[26] as number) << 16));
    const height = 1 + ((bytes[27] as number) | ((bytes[28] as number) << 8) | ((bytes[29] as number) << 16));
    return { width, height };
  }
  return undefined;
}
