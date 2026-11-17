import { HarnessError } from "../errors.ts";
import { isConnectFailure } from "./bindings.ts";
import type { Attachment } from "../types.ts";

/**
 * Getting a phone's photo to a vendor.
 *
 * Every media integration needs this on day one and every one of them writes it: a
 * vendor takes a **URL**, a phone has **bytes**, and the gap between the two is an
 * upload with a content type, a presigned PUT, and a retry. One integrator wrote 103
 * lines for it after `fal_client.upload_file()` had done it in one call in Python —
 * the only place their port was more code than the thing it replaced.
 *
 * fal's flow (verified against the live API):
 *
 *   1. `POST https://rest.alpha.fal.ai/storage/upload/initiate`
 *      `Authorization: Key $FAL_KEY`, body `{content_type, file_name}`
 *      → `{upload_url, file_url}`
 *   2. `PUT upload_url` with the raw bytes and `Content-Type` (no auth: it is signed)
 *   3. pass `file_url` to the model
 *
 * The legacy single-step `POST /storage/upload` 404s, so this file follows the two-step
 * flow. `fetch` is injected, so a test never touches the network.
 */

export interface FalStorageOptions {
  /** Default `FAL_KEY`. */
  apiKey?: string;
  /** Where `apiKey` is read from when not passed. Default `process.env`. */
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Default `https://rest.alpha.fal.ai`. */
  baseUrl?: string;
  /** Sent to the model as the file name. Default the attachment's name, else its id. */
  name?: (attachment: Attachment) => string;
}

/** One uploaded file, as the vendor will see it. */
export interface UploadedFile {
  url: string;
  /** What the vendor stored it as; useful in a log, never in a prompt. */
  name: string;
  contentType: string;
}

const DEFAULT_BASE = "https://rest.alpha.fal.ai";

/** fal storage is a vendor hop too: retry a connect failure, name the step, keep the cause. */
async function guarded(
  step: string,
  fetchImpl: typeof fetch,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await fetchImpl(url, init);
    } catch (e) {
      last = e;
      if (!isConnectFailure(e) || attempt === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    }
  }
  const cause = (last as { cause?: { code?: string } } | undefined)?.cause?.code;
  throw new HarnessError(
    "media_provider_error",
    `fal storage: ${step} — fetch failed${cause === undefined ? "" : ` (${cause})`}. The connection never opened, so nothing was uploaded.`,
    { hop: `upload-${step}`, ...(cause === undefined ? {} : { cause }) },
    { cause: last },
  );
}

function contentTypeFor(attachment: Attachment): string {
  if (attachment.mime !== undefined && attachment.mime !== "") return attachment.mime;
  switch (attachment.modality) {
    case "image":
      return "image/png";
    case "audio":
      return "audio/wav";
    case "video":
      return "video/mp4";
  }
}

/**
 * An uploader: bytes in, a reachable URL out. Pass it to `createHarness({ upload })`
 * and every binding gets a URL for an attachment that only had bytes.
 */
export type Uploader = (attachment: Attachment, bytes: Uint8Array | undefined) => Promise<string | undefined> | string | undefined;

/**
 * fal storage. Returns an `Uploader`; the harness memoises it per attachment, so
 * sending one reference to four models uploads it once.
 */
export function falStorage(options: FalStorageOptions = {}): Uploader & { upload: (attachment: Attachment, bytes: Uint8Array) => Promise<UploadedFile> } {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const base = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const nameOf = options.name ?? ((attachment: Attachment): string => attachment.name ?? `${attachment.id}.${extFor(attachment)}`);

  const upload = async (attachment: Attachment, bytes: Uint8Array): Promise<UploadedFile> => {
    const apiKey = options.apiKey ?? env["FAL_KEY"];
    if (apiKey === undefined || apiKey.trim() === "") {
      throw new HarnessError(
        "config_invalid",
        "falStorage needs a key: pass `apiKey` or set FAL_KEY. The bytes were not uploaded and no model was called.",
        { env: "FAL_KEY" },
      );
    }
    const contentType = contentTypeFor(attachment);
    const name = nameOf(attachment);

    const initiated = await guarded("initiate", fetchImpl, `${base}/storage/upload/initiate`, {
      method: "POST",
      headers: { authorization: `Key ${apiKey.trim()}`, "content-type": "application/json" },
      body: JSON.stringify({ content_type: contentType, file_name: name }),
    });
    if (!initiated.ok) {
      throw new HarnessError(
        "media_provider_error",
        `fal storage: initiate — HTTP ${String(initiated.status)} ${await safeText(initiated)}`,
        { status: initiated.status, hop: "upload-initiate" },
      );
    }
    const body = (await initiated.json()) as { upload_url?: unknown; file_url?: unknown };
    const uploadUrl = typeof body.upload_url === "string" ? body.upload_url : undefined;
    const fileUrl = typeof body.file_url === "string" ? body.file_url : undefined;
    if (uploadUrl === undefined || fileUrl === undefined) {
      throw new HarnessError(
        "media_provider_error",
        "fal storage: initiate answered without upload_url/file_url — the endpoint changed, or this is not fal storage",
        { hop: "upload-initiate" },
      );
    }

    // The PUT is signed, so it carries no Authorization header. Sending one is not
    // fatal at fal, but it is the kind of thing that breaks on another S3-compatible
    // target, and it is wrong on the face of it.
    const put = await guarded("put", fetchImpl, uploadUrl, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: bytes,
    });
    if (!put.ok) {
      throw new HarnessError(
        "media_provider_error",
        `fal storage: PUT — HTTP ${String(put.status)} ${await safeText(put)}`,
        { status: put.status, hop: "upload-put" },
      );
    }
    return { url: fileUrl, name, contentType };
  };

  const uploader: Uploader = async (attachment, bytes) => {
    if (bytes === undefined) {
      // No bytes in hand: the attachment may already have a URL, and `resolvedUrl`
      // checks that before calling here. Saying so beats a bare undefined.
      return undefined;
    }
    return (await upload(attachment, bytes)).url;
  };

  return Object.assign(uploader, { upload });
}

/** A file name the vendor will accept: no newlines, no path separators. */
function extFor(attachment: Attachment): string {
  const fromName = attachment.name?.split(".").pop();
  if (fromName !== undefined && fromName.length > 0 && fromName.length <= 5) return fromName;
  return attachment.modality === "image" ? "png" : attachment.modality === "audio" ? "wav" : "mp4";
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}
