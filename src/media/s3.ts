import { createHash, createHmac } from "node:crypto";

import { HarnessError } from "../errors.ts";
import type { BlobStore } from "../types.ts";

/**
 * S3-compatible blob storage, signed by hand.
 *
 * The harness ships zero dependencies, so this is SigV4 over `node:crypto` rather
 * than an SDK. Two reasons it exists at all: generated media on an ephemeral disk
 * disappears on every redeploy, and a serverless/container host usually has no disk
 * to speak of. Point it at AWS S3, Cloudflare R2, Backblaze B2, MinIO or anything
 * else that speaks the API.
 *
 * What it does not do: multipart uploads (a 20 MB attachment is one PUT), listing,
 * or retries. Those are the host's problem, and inventing half of them here would
 * be worse than naming them.
 */

export interface S3Options {
  bucket: string;
  region?: string;
  /** Set for MinIO / R2 / B2: forces path-style URLs against this endpoint. */
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** For temporary credentials. */
  sessionToken?: string;
  /** Key prefix, e.g. `media/`. */
  prefix?: string;
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected in tests, so a signature can be pinned. Defaults to `new Date()`. */
  now?: () => Date;
}

const ALGORITHM = "AWS4-HMAC-SHA256";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function env(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value.trim() !== "") return value;
  }
  return undefined;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string, encoding?: "hex"): string | Buffer {
  const mac = createHmac("sha256", key).update(data).digest();
  return encoding === "hex" ? mac.toString("hex") : mac;
}

/** RFC 3986: S3 signs the path with everything except unreserved characters escaped. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}



/**
 * `id` is opaque to the harness (`att_…`, `sha256:…`), so it is percent-encoded into
 * one path segment per id: a key cannot escape the prefix or collide on case.
 */
export function s3BlobStore(options: S3Options): BlobStore & {
  keyFor(id: string): string;
  put(id: string, data: Uint8Array): Promise<void>;
  get(id: string): Promise<Uint8Array | undefined>;
} {
  const region = options.region ?? env("AWS_REGION", "S3_REGION") ?? "us-east-1";
  const accessKeyId = options.accessKeyId ?? env("AWS_ACCESS_KEY_ID", "S3_ACCESS_KEY_ID");
  const secretAccessKey = options.secretAccessKey ?? env("AWS_SECRET_ACCESS_KEY", "S3_SECRET_ACCESS_KEY");
  const sessionToken = options.sessionToken ?? env("AWS_SESSION_TOKEN");
  const prefix = options.prefix ?? "";
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? ((): Date => new Date());

  if (accessKeyId === undefined || secretAccessKey === undefined) {
    // A store that silently writes nowhere is worse than a boot failure.
    throw new HarnessError("config_invalid", "s3BlobStore needs accessKeyId/secretAccessKey (or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY)");
  }

  const keyFor = (id: string): string => `${prefix}${encodeSegment(id)}`;

  const hostFor = (): { base: string; pathPrefix: string } => {
    if (options.endpoint !== undefined) {
      const url = new URL(options.endpoint);
      return { base: url.origin, pathPrefix: `/${options.bucket}` };
    }
    return { base: `https://${options.bucket}.s3.${region}.amazonaws.com`, pathPrefix: "" };
  };

  const sign = (
    method: "GET" | "PUT",
    path: string,
    payloadHash: string,
    now: Date,
  ): Headers => {
    const amzDate = `${now.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
    const dateStamp = amzDate.slice(0, 8);
    const { base } = hostFor();
    const host = new URL(base).host;

    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (sessionToken !== undefined) headers["x-amz-security-token"] = sessionToken;

    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
    const signedHeaders = names.join(";");
    const canonicalRequest = [method, path, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp) as Buffer;
    const kRegion = hmac(kDate, region) as Buffer;
    const kService = hmac(kRegion, "s3") as Buffer;
    const kSigning = hmac(kService, "aws4_request") as Buffer;
    const signature = hmac(kSigning, stringToSign, "hex") as string;

    const out = new Headers();
    for (const name of names) if (name !== "host") out.set(name, headers[name] as string);
    out.set(
      "authorization",
      `${ALGORITHM} Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    );
    return out;
  };

  return {
    keyFor,
    async put(id, data) {
      const payloadHash = sha256Hex(data);
      const { base, pathPrefix } = hostFor();
      const path = `${pathPrefix}/${keyFor(id)}`;
      const res = await doFetch(`${base}${path}`, {
        method: "PUT",
        headers: sign("PUT", path, payloadHash, now()),
        body: data,
      });
      if (!res.ok) {
        throw new HarnessError(
          "store_error",
          `s3 put ${keyFor(id)}: HTTP ${String(res.status)} ${(await res.text()).slice(0, 200)}`,
          { id },
        );
      }
    },
    async get(id) {
      const { base, pathPrefix } = hostFor();
      const path = `${pathPrefix}/${keyFor(id)}`;
      const res = await doFetch(`${base}${path}`, {
        method: "GET",
        headers: sign("GET", path, EMPTY_SHA256, now()),
      });
      if (res.status === 404) return undefined;
      if (!res.ok) {
        throw new HarnessError("store_error", `s3 get ${keyFor(id)}: HTTP ${String(res.status)}`, { id });
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
