/**
 * Vendor webhook verification.
 *
 * The vendor signs each delivery with `x-signature: sha256=<hex>` over
 * `<x-timestamp>.<raw body>`. Without this check `/webhooks/vendor` is a public
 * endpoint that marks any job finished for anyone who can guess a request id,
 * so verification is not optional.
 *
 * Two operational details that are easy to get wrong:
 *
 *  - the MAC covers the *raw* body, so it has to be checked before JSON.parse
 *    (re-serialising changes key order and whitespace);
 *  - a rotated secret means deliveries signed with the previous secret are
 *    still in flight, so both are accepted until the vendor's retry window ends.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Anything older or newer than this is a replay, not a delivery. */
export const MAX_SKEW_MS = 5 * 60_000;

export interface WebhookHeaders {
  timestamp: string | undefined;
  signature: string | undefined;
}

export type Verification = { ok: true; secretIndex: number } | { ok: false; reason: string };

/**
 * `secrets` is ordered current-first, previous-second. `secretIndex` in the
 * result says which one matched, which is what tells you a rotation is done.
 */
export function verifyWebhook(
  rawBody: string,
  headers: WebhookHeaders,
  secrets: readonly string[],
  now: number = Date.now(),
): Verification {
  const timestamp = headers.timestamp;
  const signature = headers.signature;

  if (timestamp === undefined || timestamp === "") return { ok: false, reason: "missing x-timestamp" };
  if (signature === undefined || signature === "") return { ok: false, reason: "missing x-signature" };

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) return { ok: false, reason: "x-timestamp is not a number" };
  if (Math.abs(now - sentAt) > MAX_SKEW_MS) return { ok: false, reason: "x-timestamp outside the 5 minute window" };

  const hex = /^sha256=([0-9a-f]{64})$/.exec(signature)?.[1];
  if (hex === undefined) return { ok: false, reason: "x-signature is not sha256=<64 hex chars>" };

  const given = Buffer.from(hex, "hex");
  for (const [index, secret] of secrets.entries()) {
    if (secret === "") continue;
    const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
    if (expected.length === given.length && timingSafeEqual(expected, given)) {
      return { ok: true, secretIndex: index };
    }
  }
  return { ok: false, reason: "signature does not match any configured secret" };
}
