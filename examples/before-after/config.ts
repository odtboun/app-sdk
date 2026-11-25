/**
 * One config for both implementations, so the comparison is about the client
 * code and nothing else: same vendor, same 40-second job, same webhook secret.
 *
 * `delayMs` is explicit and shared. Both examples experience the same wall-clock
 * latency; nothing sleeps behind the scenes.
 */

export const delayMs = Number(process.env.BEFORE_AFTER_DELAY_MS ?? 40_000);

/** The vendor. A real deployment would put this behind its own domain. */
export const providerPort = Number(process.env.BEFORE_AFTER_PROVIDER_PORT ?? 8787);
export const providerUrl = `http://127.0.0.1:${providerPort}`;

/** The app's own server (the "before" implementation). */
export const appPort = Number(process.env.BEFORE_AFTER_APP_PORT ?? 8788);
export const appUrl = `http://127.0.0.1:${appPort}`;

/** Current and previous webhook secrets: rotation is a real operational fact. */
export const webhookSecret = process.env.BEFORE_AFTER_WEBHOOK_SECRET ?? "whsec_current_demo";
export const previousWebhookSecret =
  process.env.BEFORE_AFTER_WEBHOOK_SECRET_PREVIOUS ?? "whsec_previous_demo";

/** The vendor's model id, its unit and its price — one row, as a binding would say. */
export const model = "acme/video-1";
export const unit = "job" as const;
export const priceMicrosPerUnit = 20_000; // $0.02 per job

/** Sent as `Authorization: Key …`; the fake vendor only checks that it is present. */
export const providerKey = process.env.BEFORE_AFTER_PROVIDER_KEY ?? "demo_provider_key";

/** Prompt both sides send, so the results are comparable. */
export const prompt = "a paper boat drifting down a rain gutter, cinematic, 5 seconds";
