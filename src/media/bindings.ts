import { HarnessError } from "../errors.ts";
import { mp4DurationMs } from "./attachments.ts";
import type { Attachment, Modality } from "../types.ts";

/**
 * Model bindings — one executor, any model, any modality.
 *
 * `docs/MODEL_BINDINGS.md` §2 is the normative shape and this file is its
 * TypeScript form, field for field: the document's JSON *is* a binding, so nothing
 * here renames it. Three rules make it scale: `sync` (one POST) and `queue`
 * (submit → poll → fetch) are written once, so every vendor is a row; an unmapped
 * field omits its key rather than sending `""`; and money is `quantity × price` in
 * integer micro-dollars (`MEDIA.md` §8), rounded once.
 */

// ---------------------------------------------------------------------------
// §2 The binding
// ---------------------------------------------------------------------------

/** What the app asks for. One binding per capability per app. */
export type ModelCapability = "image" | "video" | "video_understanding" | "stt" | "tts";

export const MODEL_CAPABILITIES: readonly ModelCapability[] = [
  "image",
  "video",
  "video_understanding",
  "stt",
  "tts",
] as const;

/** `sync` = one POST; `queue` = submit → poll → fetch (Fal, most video APIs). */
export type BindingTransport = "sync" | "queue";

/** The unit the vendor bills in (`MEDIA.md` §8). */
export type BillingUnit = "image" | "megapixel" | "second" | "minute" | "kchar" | "job";

export const BILLING_UNITS: readonly BillingUnit[] = [
  "image",
  "megapixel",
  "second",
  "minute",
  "kchar",
  "job",
] as const;

/** How the key travels: read from `env` **at call time**, never stored. `header: ""` = no auth. */
export interface BindingAuth {
  header: string;
  /** `Key` (Fal), `Bearer` (OpenAI-shaped), or `""` for a bare `x-api-key`. */
  scheme: string;
  /** Environment variable name. `""` when there is no key. */
  env: string;
}

/**
 * Semantic input → request field name. The keys are a fixed vocabulary: anything
 * else is `extras`, and an input derived from an attachment is bespoke code.
 */
/**
 * One semantic input, mapped to a request field. A plain string is the common case.
 * The object form exists because some endpoints take an ARRAY of urls —
 * Gemini's edit endpoint wants `image_urls: [..]`, and sending a bare string there is
 * an HTTP 422 *after* the upload and the queue, i.e. after the money.
 */
export type FieldMapping = string | { name: string; array?: boolean };

export interface BindingFields {
  prompt?: FieldMapping;
  video_url?: FieldMapping;
  image_url?: FieldMapping;
  audio_url?: FieldMapping;
  duration?: FieldMapping;
  aspect?: FieldMapping;
  /** video understanding's `detailed_analysis`-style toggle. */
  detailed?: FieldMapping;
  /** Literal fields merged into every body (model pins, language, safety flags). */
  extras?: Record<string, unknown>;
}

/** One (provider, model, capability) in declarative form. snake_case is the contract. */
export interface ModelBinding {
  capability: ModelCapability;
  provider: string;
  model: string;
  /** Absolute URL. Absent means `${base}/${model}` (default base: Fal's queue root). */
  endpoint?: string;
  transport: BindingTransport;
  auth: BindingAuth;
  fields: BindingFields;
  /** Ordered dotted paths (`images.0.url`); the first that resolves wins. */
  result_paths: string[];
  unit: BillingUnit;
  /** Integer micro-USD per unit. No float money. */
  price_micros_per_unit: number;
}

/** §3: what a request puts in a binding. Never a free-form map. */
export interface BindingParams {
  /** Seconds of footage / audio, the numeric form. */
  duration_sec?: number;
  /**
   * The vendor's own duration value, verbatim, and it wins over `duration_sec`.
   * Fal documents a *string* here (`"5"`), which is why the two exist.
   */
  duration?: string | number;
  aspect?: string;
  detailed?: boolean;
  /**
   * What to bill, when it is not what is sent. A video edit bills its *output*
   * length but the vendor takes no duration field, so the request cannot say it.
   */
  bill_seconds?: number;
  /** Output size, for a model that bills per megapixel (`image_size` is read too). */
  width?: number;
  height?: number;
  image_size?: Record<string, unknown>;
  /** Per-call literal fields, merged after the binding's own `fields.extras`. */
  extras?: Record<string, unknown>;
}

export interface BindingCtx {
  /** The caller's text: a question, a caption instruction, or the text to speak. */
  prompt?: string;
  /** `image`, `audio` or `video`, with a reachable `url` (or one `deps.getUrl` can mint). */
  attachment?: Attachment;
  /**
   * Every input, in order. `attachment` is `attachments[0]` when this is set, so an
   * existing single-input call keeps working and a multi-reference edit becomes
   * possible without a second code path.
   */
  attachments?: Attachment[];
  params?: BindingParams;
}

/** `fetch` is injected so the path is testable offline; `getUrl` mints a signed url (§4). */
export interface BindingDeps {
  fetch: typeof fetch;
  /** May be async: uploading bytes is I/O, and pretending otherwise leaks a promise. */
  getUrl?: (attachment: Attachment) => string | undefined | Promise<string | undefined>;
  /** Where `auth.env` is read from. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * A credential the caller has already resolved (a constructor-time key). It
   * wins over `auth.env`, so an adapter that validates its key at construction
   * does not have to keep it in the environment too.
   */
  auth?: string;
  /** Extra headers, merged over the binding's. Names are lowercased. */
  headers?: Record<string, string>;
  /** Where `${base}/${model}` resolves. Default `https://queue.fal.run`. */
  baseUrl?: string;
  /**
   * How long one queue job may take, in milliseconds. **Default 600_000 (10 minutes)**,
   * because a GPU job is minutes and no video model finishes in the ~50 s that
   * 120 polls × 250 ms used to allow.
   */
  pollMaxWaitMs?: number;
  /** First poll interval. Default 250 ms. */
  pollIntervalMs?: number;
  /** Each poll lengthens the next wait by this factor. Default 1.5. */
  pollBackoff?: number;
  /** Ceiling for the interval, so a long job still checks in. Default 5_000 ms. */
  pollMaxIntervalMs?: number;
  /** An optional extra cap, in polls. The deadline is the real bound. */
  pollAttempts?: number;
  /** Injected clock, so a test can prove the deadline without waiting ten minutes. */
  now?: () => number;
  /** Attempts per hop for a connect failure (the request never reached the vendor). Default 3. */
  retryAttempts?: number;
  /** First backoff, doubling per attempt. Default 250 ms. */
  retryDelayMs?: number;
  /** Injected so a test never waits on a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Fetch the bytes behind a binary result, instead of returning only its url. */
  download?: boolean;
}

/** The answer, plus what it cost. Text or bytes — never both. */
export interface BindingOutcome {
  /** When the model answers text (understanding, transcription). */
  text?: string;
  /** The bytes, when `deps.download` is on and the vendor answered with a url. */
  bytes?: Uint8Array;
  /**
   * What the vendor says it billed, in USD, when its response says. `costMicros` is our
   * estimate from the binding's price; on a router or a custom graph the two differ, and
   * the invoice is the one a customer argues with.
   */
  providerCostUsd?: number;
  mime?: string;
  /** The vendor's own url for the result (the artifact's address, not its id). */
  url?: string;
  provider: string;
  model: string;
  unit: BillingUnit;
  quantity: number;
  costMicros: number;
  /** The response body the result paths were read from, for a field this binding cannot name. */
  response: Record<string, unknown>;
  /** Which `result_paths` entry resolved, for diagnosis. */
  path?: string;
}

/** `MEDIA.md` §8 bills per second; a clip with no duration bills as 5 s, never 0. */
export const DEFAULT_BILLED_SECONDS = 5;

/**
 * The poll ceiling. 120 polls × 250 ms was ~50 s of sleeping plus request latency —
 * measured to fail every real fal video job (53.7 s, 59.5 s, 71.1 s and 280.1 s),
 * and to fail a 46–205 s podcast workflow. A deadline in milliseconds is the only
 * honest unit here: attempts × interval is not a duration once RTT is included.
 */
export const DEFAULT_POLL_MAX_WAIT_MS = 600_000;
export const DEFAULT_POLL_INTERVAL_MS = 250;
export const DEFAULT_POLL_BACKOFF = 1.5;
export const DEFAULT_POLL_MAX_INTERVAL_MS = 5_000;

/** Capabilities whose answer is bytes. The rest answer text. */
const BINARY: Record<ModelCapability, boolean> = {
  image: true,
  video: true,
  video_understanding: false,
  stt: false,
  tts: true,
};

/** The input each capability needs, and the field that must carry it. */
const INPUT: Record<ModelCapability, { modalities: Modality[]; required: boolean; field: keyof BindingFields }> = {
  image: { modalities: ["image"], required: false, field: "image_url" },
  video: { modalities: ["image", "video"], required: false, field: "video_url" },
  video_understanding: { modalities: ["video"], required: true, field: "video_url" },
  stt: { modalities: ["audio"], required: true, field: "audio_url" },
  tts: { modalities: [], required: false, field: "prompt" },
};

/** Which body field receives an attachment of this modality, if the binding maps it. */
/** The request field name, whichever mapping form was written. */
export function fieldName(mapping: FieldMapping | undefined): string | undefined {
  if (mapping === undefined) return undefined;
  if (typeof mapping === "string") return mapping;
  return mapping.name;
}

/** True when this input is a list on the wire (`image_urls: [..]`). */
export function fieldIsArray(mapping: FieldMapping | undefined): boolean {
  return typeof mapping === "object" && mapping !== undefined && mapping.array === true;
}

function attachmentField(binding: ModelBinding, modality: Modality): FieldMapping | undefined {
  if (modality === "video") return binding.fields.video_url;
  if (modality === "image") return binding.fields.image_url;
  return binding.fields.audio_url;
}

// ---------------------------------------------------------------------------
// Validation — strict at load, so a broken mapping never reaches a request
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/** `{ name, array? }` — the array form of a field mapping. */
function isFieldObject(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!nonEmpty(value["name"])) return false;
  const array = value["array"];
  return array === undefined || typeof array === "boolean";
}

function describe(binding: Partial<ModelBinding>): string {
  const model = nonEmpty(binding.model) ? binding.model : "(no model)";
  const capability = nonEmpty(binding.capability) ? binding.capability : "(no capability)";
  return `${String(capability)}/${String(model)}`;
}

/**
 * A binding that cannot be executed is a startup error with the fix in its message
 * (MEDIA §12.8 refuses to invent a model id; this refuses to invent a field).
 */
export function assertBinding(binding: ModelBinding): ModelBinding {
  if (!isRecord(binding)) {
    throw new HarnessError("config_invalid", "a model binding must be an object (docs/MODEL_BINDINGS.md §2)");
  }
  if (!MODEL_CAPABILITIES.includes(binding.capability)) {
    throw new HarnessError(
      "config_invalid",
      `binding capability '${String(binding.capability)}' is not one of ${MODEL_CAPABILITIES.join(", ")} (docs/MODEL_BINDINGS.md §2)`,
      { capability: binding.capability },
    );
  }
  for (const key of ["provider", "model"] as const) {
    if (!nonEmpty(binding[key])) {
      throw new HarnessError(
        "config_invalid",
        `binding ${describe(binding)} has no \`${key}\`; both \`provider\` and \`model\` are required`,
        { binding },
      );
    }
  }
  if (binding.transport !== "sync" && binding.transport !== "queue") {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} has transport '${String(binding.transport)}'; expected 'sync' or 'queue'`,
      { provider: binding.provider, model: binding.model },
    );
  }
  if (binding.endpoint !== undefined) {
    try {
      new URL(binding.endpoint);
    } catch {
      throw new HarnessError(
        "config_invalid",
        `binding ${describe(binding)} has endpoint '${binding.endpoint}', which is not an absolute URL; omit it to use \`{base_url}/{model}\``,
        { provider: binding.provider, model: binding.model },
      );
    }
  }
  const auth = binding.auth;
  if (!isRecord(auth) || typeof auth.header !== "string" || typeof auth.scheme !== "string" || typeof auth.env !== "string") {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} needs \`auth: { header, scheme, env }\`; use \`{ "header": "", "scheme": "", "env": "" }\` for an unauthenticated endpoint`,
      { provider: binding.provider, model: binding.model },
    );
  }
  if (!isRecord(binding.fields)) {
    throw new HarnessError("config_invalid", `binding ${describe(binding)} needs a \`fields\` object`, {
      provider: binding.provider,
      model: binding.model,
    });
  }
  for (const [name, field] of Object.entries(binding.fields)) {
    const ok =
      name === "extras" ? isRecord(field) : field === undefined || nonEmpty(field) || isFieldObject(field);
    if (!ok) {
      throw new HarnessError(
        "config_invalid",
        `binding ${describe(binding)}: \`fields.${name}\` must be a request field name (a non-empty string) or \`{ "name": "image_urls", "array": true }\`${name === "extras" ? ", or an object of literal fields" : ""}; omit it when the model takes no such input`,
        { provider: binding.provider, model: binding.model, field: name },
      );
    }
  }
  // The mapping the capability cannot work without: a transcription binding that
  // does not say where the audio goes would silently send nothing. An `image` or
  // `video` binding may be text-only, so its optional input is not required here —
  // `assertInput` asks only when an attachment is actually passed.
  const rule = INPUT[binding.capability];
  if (rule.required || binding.capability === "tts") {
    const required = binding.capability === "tts" ? "prompt" : rule.field;
    if (!nonEmpty(binding.fields[required])) {
      throw new HarnessError(
        "config_invalid",
        `binding ${describe(binding)}: a '${binding.capability}' binding must say which request field carries its input (\`fields.${required}\`)`,
        { provider: binding.provider, model: binding.model, capability: binding.capability },
      );
    }
  }
  if (!Array.isArray(binding.result_paths) || binding.result_paths.length === 0 || !binding.result_paths.every(nonEmpty)) {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} needs \`result_paths\`: an ordered, non-empty list of dotted paths (e.g. ["output", "text"])`,
      { provider: binding.provider, model: binding.model },
    );
  }
  if (!BILLING_UNITS.includes(binding.unit)) {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} has unit '${String(binding.unit)}'; expected one of ${BILLING_UNITS.join(", ")}`,
      { provider: binding.provider, model: binding.model },
    );
  }
  if (!Number.isInteger(binding.price_micros_per_unit) || binding.price_micros_per_unit < 0) {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} needs \`price_micros_per_unit\` as a non-negative integer of micro-USD (integer money, never a float)`,
      { provider: binding.provider, model: binding.model },
    );
  }
  return binding;
}

/** §6: an app binding replaces the default for its capability wholesale. */
export function mergeBindings(defaults: ModelBinding[], overrides: readonly ModelBinding[] = []): ModelBinding[] {
  const byCapability = new Map<ModelCapability, ModelBinding>();
  for (const binding of [...defaults, ...overrides]) {
    assertBinding(binding);
    byCapability.set(binding.capability, binding);
  }
  return [...byCapability.values()];
}

export function bindingFor(bindings: readonly ModelBinding[], capability: ModelCapability): ModelBinding | undefined {
  return bindings.find((binding) => binding.capability === capability);
}

// ---------------------------------------------------------------------------
// §3 / §4 Body, endpoint, transport
// ---------------------------------------------------------------------------

/** `{base_url}/{model}`, unless the binding names its own absolute endpoint. */
export function bindingEndpoint(binding: ModelBinding, baseUrl = "https://queue.fal.run"): string {
  if (nonEmpty(binding.endpoint)) return binding.endpoint as string;
  return `${baseUrl.replace(/\/+$/, "")}/${binding.model}`;
}

function put(body: Record<string, unknown>, field: string | undefined, value: unknown): void {
  if (!nonEmpty(field)) return;
  if (value === undefined || value === null) return;
  // An empty string is not a value: sending `{"prompt": ""}` is how a wrong field
  // name turns into a model that answers nothing.
  if (typeof value === "string" && value.trim() === "") return;
  body[field as string] = value;
}

/** Mapped inputs, then `fields.extras`, then `params.extras` — most specific last. */
export function bindingBody(binding: ModelBinding, ctx: BindingCtx): Record<string, unknown> {
  const fields = binding.fields;
  const params = ctx.params ?? {};
  const body: Record<string, unknown> = {};

  put(body, fieldName(fields.prompt), ctx.prompt);
  const inputs = ctx.attachments ?? (ctx.attachment === undefined ? [] : [ctx.attachment]);
  const primary = inputs[0];
  if (primary !== undefined) {
    const mapping = attachmentField(binding, primary.modality);
    const name = fieldName(mapping);
    if (fieldIsArray(mapping)) {
      // Order is the caller's order: reference one is the subject, the rest are style.
      const urls = inputs
        .filter((input) => input.modality === primary.modality)
        .map((input) => input.url)
        .filter((url): url is string => nonEmpty(url));
      if (urls.length > 0) put(body, name, urls);
    } else {
      put(body, name, primary.url);
    }
  }
  put(body, fieldName(fields.duration), params.duration ?? params.duration_sec);
  put(body, fieldName(fields.aspect), params.aspect);
  // A pass, not a value: `detailed: false` is the absence of the field.
  put(body, fieldName(fields.detailed), params.detailed === true ? true : undefined);

  for (const [key, value] of Object.entries(fields.extras ?? {})) put(body, key, value);
  for (const [key, value] of Object.entries(params.extras ?? {})) put(body, key, value);
  return body;
}

function numberParam(ctx: BindingCtx, key: "width" | "height"): number | undefined {
  const params = ctx.params ?? {};
  const direct = params[key];
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  const size = params.image_size;
  if (isRecord(size)) {
    const value = size[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * The output's own size in megapixels, read from the response next to the url the binding
 * pointed at (`images.0.url` → `images.0.width/height`). A model that bills per megapixel
 * bills for what it produced, so this is the only honest quantity.
 */
function outputMegapixels(response: Record<string, unknown>, path: string): number | undefined {
  const parentPath = path.split(".").slice(0, -1).join(".");
  const candidate = parentPath === "" ? response : getPath(response, parentPath);
  const own = isRecord(candidate) ? candidate : undefined;
  const ownWidth = own?.["width"];
  const ownHeight = own?.["height"];
  if (typeof ownWidth === "number" && typeof ownHeight === "number" && ownWidth > 0 && ownHeight > 0) {
    return (ownWidth * ownHeight) / 1_000_000;
  }
  // Some models report the size on the envelope rather than the item.
  return undefined;
}

/** Seconds the request asks for or carries, if any. */
function explicitSeconds(ctx: BindingCtx): number | undefined {
  const params = ctx.params ?? {};
  if (typeof params.bill_seconds === "number" && Number.isFinite(params.bill_seconds)) {
    return Math.max(0, params.bill_seconds);
  }
  if (typeof params.duration_sec === "number" && Number.isFinite(params.duration_sec)) {
    return Math.max(0, params.duration_sec);
  }
  const verbatim = params.duration;
  const parsed = typeof verbatim === "number" ? verbatim : typeof verbatim === "string" ? Number(verbatim) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
}

/** What to bill: the request's seconds, then the attachment's, then §8's 5 s floor. */
export function billedQuantity(unit: BillingUnit, ctx: BindingCtx): number {
  const attachment = ctx.attachment;
  const known = attachment?.duration_ms !== undefined && attachment.duration_ms > 0 ? attachment.duration_ms : undefined;
  switch (unit) {
    case "image":
      // A gallery of four is four billed images; a single-image call is 1.
      return Math.max(1, ctx.attachments?.length ?? 1);
    case "megapixel": {
      // Most image models on fal bill per output megapixel, not per image. Before the
      // call all we know is the requested size, so the estimate assumes 1 MP unless the
      // request says otherwise; the billed quantity comes from the output's own pixels.
      const width = numberParam(ctx, "width");
      const height = numberParam(ctx, "height");
      if (width !== undefined && height !== undefined && width > 0 && height > 0) {
        return (width * height) / 1_000_000;
      }
      return 1;
    }
    case "job":
      // A custom fal graph bills per run, whatever it produces inside it.
      return 1;
    case "second": {
      const seconds = explicitSeconds(ctx);
      if (seconds !== undefined) return seconds;
      return known === undefined ? DEFAULT_BILLED_SECONDS : known / 1000;
    }
    case "minute": {
      const seconds = explicitSeconds(ctx);
      if (seconds !== undefined) return seconds / 60;
      // A second is the floor: a transcription with no duration still cost a call.
      return (known ?? 1_000) / 60_000;
    }
    case "kchar":
      return (ctx.prompt ?? "").length / 1_000;
  }
}

/** Integer micro-dollars: `quantity × price`, rounded once. */
export function bindingCostMicros(unit: BillingUnit, priceMicrosPerUnit: number, quantity: number): number {
  if (!BILLING_UNITS.includes(unit)) {
    throw new HarnessError("config_invalid", `cannot price '${String(unit)}'; expected one of ${BILLING_UNITS.join(", ")}`);
  }
  return Math.round(Math.max(0, quantity) * priceMicrosPerUnit);
}

/**
 * The vendor's own receipt: `usage.cost` (OpenRouter, and fal workflows that bill
 * through a proxy) or a top-level `cost`. Absent when the vendor does not say, which is
 * different from zero — a false zero in a cost report is worse than a null.
 */
function receiptUsd(response: Record<string, unknown>): number | undefined {
  const usage = response["usage"];
  const candidates = [isRecord(usage) ? usage["cost"] : undefined, response["cost"]];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) return candidate;
  }
  return undefined;
}

/** A dotted path read with array indices: `images.0.url`, `data.text`, `output`. */
export function getPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0) return undefined;
      current = current[index];
      continue;
    }
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

/** The first path that resolves: a string, an object with `url`/`text`, or a list of those. */
export function firstResultPath(
  response: unknown,
  paths: readonly string[],
): { value: string; path: string } | undefined {
  for (const path of paths) {
    const resolved = asResultString(getPath(response, path));
    if (resolved !== undefined) return { value: resolved, path };
  }
  return undefined;
}

function asResultString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = asResultString(item);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (isRecord(value)) return asResultString(value["url"]) ?? asResultString(value["text"]);
  return undefined;
}

function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function defaultMime(capability: ModelCapability): string {
  if (capability === "image") return "image/png";
  if (capability === "video") return "video/mp4";
  return "audio/wav";
}

// ---------------------------------------------------------------------------
// The executor
// ---------------------------------------------------------------------------

async function resolvedUrl(attachment: Attachment, deps: BindingDeps): Promise<string | undefined> {
  const direct = attachment.url;
  if (nonEmpty(direct)) return direct;
  const minted = await deps.getUrl?.(attachment);
  return nonEmpty(minted) ? minted : undefined;
}

/** §3, before the first fetch: wrong or missing modality is a typed error, not a 400. */
function assertInput(binding: ModelBinding, ctx: BindingCtx): void {
  const rule = INPUT[binding.capability];
  const attachments = ctx.attachments ?? (ctx.attachment === undefined ? [] : [ctx.attachment]);

  if (attachments.length === 0) {
    if (!rule.required) return;
    throw new HarnessError(
      "media_invalid",
      `binding ${describe(binding)} needs a ${rule.modalities.join("/")} attachment; none was passed — '${binding.capability}' cannot run without its input`,
      { provider: binding.provider, model: binding.model, capability: binding.capability },
    );
  }

  // Text-only capability given an input: say how many arrived, because "I passed five
  // references" and "I passed one" are different bugs for whoever reads the log.
  if (rule.modalities.length === 0) {
    const count = attachments.length === 1 ? `a ${attachments[0]?.modality ?? "media"}` : `${String(attachments.length)} ${attachments[0]?.modality ?? "media"}`;
    throw new HarnessError(
      "media_invalid",
      `binding ${describe(binding)} is '${binding.capability}' and takes text, not ${count} attachment`,
      { ids: attachments.map((a) => a.id), capability: binding.capability },
    );
  }

  for (const input of attachments) {
    if (!rule.modalities.includes(input.modality)) {
      throw new HarnessError(
        "media_invalid",
        `binding ${describe(binding)} is '${binding.capability}' and takes ${rule.modalities.join("/")}, not ${input.modality} ('${input.id}')`,
        { id: input.id, modality: input.modality, capability: binding.capability },
      );
    }
  }

  const mapped = attachmentField(binding, attachments[0]!.modality);
  if (!nonEmpty(fieldName(mapped))) {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} receives a ${attachments[0]!.modality} but maps no field for it; add \`fields.${rule.field}\``,
      { provider: binding.provider, model: binding.model, modality: attachments[0]!.modality },
    );
  }
  // An array field with one input is legal (an array of one), but a caller who passes
  // five references to a scalar field is silently losing four of them.
  if (attachments.length > 1 && !fieldIsArray(mapped)) {
    throw new HarnessError(
      "config_invalid",
      `binding ${describe(binding)} received ${String(attachments.length)} ${attachments[0]!.modality} inputs but \`fields.${rule.field}\` is a single field. ` +
        `Map it as an array — \`{ "name": "image_urls", "array": true }\` — or pass one attachment; sending a scalar would drop ${String(attachments.length - 1)} of them.`,
      { provider: binding.provider, model: binding.model, passed: attachments.length, field: rule.field },
    );
  }
}

function requestHeaders(binding: ModelBinding, deps: BindingDeps): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const { header, scheme, env } = binding.auth;

  if (nonEmpty(header)) {
    const envName = nonEmpty(env) ? (env as string) : undefined;
    const fromEnv = envName === undefined ? undefined : (deps.env ?? process.env)[envName];
    const key = nonEmpty(deps.auth) ? (deps.auth as string) : nonEmpty(fromEnv) ? (fromEnv as string) : undefined;
    if (key === undefined) {
      throw new HarnessError(
        "config_invalid",
        `binding ${describe(binding)} reads its key from ${
          envName === undefined ? "nowhere: its auth names no env var" : envName
        }; set it (or pass \`auth\`), the request was not sent`,
        { provider: binding.provider, model: binding.model, env: envName ?? null },
      );
    }
    // Header names are case-insensitive, and lowercase is what `fetch` sends anyway.
    headers[header.toLowerCase()] = nonEmpty(scheme) ? `${scheme as string} ${key}` : key;
  }
  for (const [name, value] of Object.entries(deps.headers ?? {})) headers[name.toLowerCase()] = value;
  return headers;
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    return "";
  }
}

async function readObject(response: Response, binding: ModelBinding, what: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: ${what} for '${binding.model}' returned a body that is not JSON`,
      { provider: binding.provider, model: binding.model },
    );
  }
  if (!isRecord(parsed)) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: ${what} for '${binding.model}' returned ${Array.isArray(parsed) ? "a JSON array" : typeof parsed}, not an object`,
      { provider: binding.provider, model: binding.model },
    );
  }
  return parsed;
}

/** The undici code behind a `TypeError: fetch failed`, which is otherwise a shrug. */
function fetchCause(e: unknown): string | undefined {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  if (cause === undefined) return undefined;
  return typeof cause.code === "string" ? cause.code : typeof cause.message === "string" ? cause.message : undefined;
}

/**
 * A fetch that names the hop it was on. `media_provider_error: fetch failed` cost a
 * customer an hour; `media_provider_error: submit — fetch failed (UND_ERR_CONNECT_TIMEOUT)`
 * costs a minute, and the `cause` is preserved for the stack.
 */
/**
 * Failures where the request never reached the vendor: the socket was never established.
 * Retrying one of these cannot double-charge, so every hop retries them — including the
 * submit, which is otherwise the one call a client must not blindly repeat.
 */
const CONNECT_FAILURES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_CONNECT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function isConnectFailure(e: unknown): boolean {
  const code = fetchCause(e);
  return code !== undefined && (CONNECT_FAILURES.has(code) || CONNECT_FAILURES.has(code.split(" ")[0] ?? ""));
}

/**
 * A fetch that names the hop it was on, and retries only what is safe to retry.
 *
 * `media_provider_error: fetch failed` cost a customer an hour; the hop and the undici
 * code turn that into a diagnosis. And connect failures are the common case on a flaky
 * link — measured at 5 of 12 live calls on one integration, 0 of 30 after they added a
 * keep-alive client and a retry — so they get three attempts with exponential backoff
 * before the error is raised. A response of any status is never retried here.
 */
export interface FetchTarget {
  provider: string;
  model: string;
}

/**
 * The guarded fetch, exported for callers that are not a binding — a blob download, or a
 * lazy artifact fetched through the journal. Every vendor hop goes through one function so
 * a retry, a hop name and a cause cannot be forgotten in one of them (they were, once).
 */
export async function fetchWithRetry(
  hop: string,
  target: FetchTarget,
  deps: BindingDeps,
  input: string,
  init?: RequestInit,
): Promise<Response> {
  return await tryFetch(hop, target, deps, input, init);
}

async function tryFetch(
  hop: string,
  binding: FetchTarget,
  deps: BindingDeps,
  input: string,
  init?: RequestInit,
): Promise<Response> {
  const attempts = Math.max(1, deps.retryAttempts ?? 3);
  const baseDelay = Math.max(0, deps.retryDelayMs ?? 250);
  const sleep =
    deps.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));

  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await deps.fetch(input, init);
    } catch (e) {
      last = e;
      const retryable = isConnectFailure(e) && attempt < attempts;
      if (!retryable) break;
      await sleep(baseDelay * 2 ** (attempt - 1));
    }
  }

  const code = fetchCause(last);
  const attemptsUsed = isConnectFailure(last) ? attempts : 1;
  throw new HarnessError(
    "media_provider_error",
    `${binding.provider}: ${hop} — fetch failed${code === undefined ? "" : ` (${code})`}` +
      (attemptsUsed > 1 ? ` after ${String(attemptsUsed)} attempts` : "") +
      ". The connection never opened, so nothing was sent to the model — retry is safe; check the network, not the payload.",
    {
      provider: binding.provider,
      model: binding.model,
      hop,
      attempts: attemptsUsed,
      ...(code === undefined ? {} : { cause: code }),
    },
    { cause: last },
  );
}

async function post(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  binding: ModelBinding,
  deps: BindingDeps,
): Promise<Record<string, unknown>> {
  const response = await tryFetch("submit", binding, deps, url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: submit '${binding.model}' — HTTP ${String(response.status)} ${await safeText(response)}`,
      { provider: binding.provider, model: binding.model, status: response.status, hop: "submit" },
    );
  }
  return await readObject(response, binding, "submit");
}

/** One POST, answer in the response. */
async function syncTransport(
  endpoint: string,
  body: unknown,
  headers: Record<string, string>,
  binding: ModelBinding,
  deps: BindingDeps,
): Promise<Record<string, unknown>> {
  const response = await tryFetch("call", binding, deps, endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: '${binding.model}' — HTTP ${String(response.status)} ${await safeText(response)}`,
      { provider: binding.provider, model: binding.model, status: response.status, hop: "call" },
    );
  }
  return await readObject(response, binding, "response");
}

/**
 * Where a submitted job can be found later. Journaled by `wait: false`, so a later
 * poll — or a different process — resumes the job instead of paying for a second one.
 */
export interface SubmittedJob {
  statusUrl: string;
  responseUrl: string;
  requestId?: string;
}

/** The queue handshake: POST, then read the two urls fal hands back. */
function jobHandles(job: Record<string, unknown>, endpoint: string, binding: ModelBinding): SubmittedJob {
  const requestId = typeof job["request_id"] === "string" ? job["request_id"] : undefined;
  const statusUrl =
    typeof job["status_url"] === "string"
      ? job["status_url"]
      : requestId === undefined
        ? undefined
        : `${endpoint}/requests/${requestId}/status`;
  const responseUrl =
    typeof job["response_url"] === "string"
      ? job["response_url"]
      : requestId === undefined
        ? undefined
        : `${endpoint}/requests/${requestId}`;
  if (statusUrl === undefined || responseUrl === undefined) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: the queue response for '${binding.model}' carried neither status_url/response_url nor request_id`,
      { provider: binding.provider, model: binding.model },
    );
  }
  return {
    statusUrl,
    responseUrl,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/**
 * Poll one submitted job until it finishes, or until the deadline says it will not.
 *
 * A deadline, not an attempt cap: the interval grows, so `attempts × interval` stops
 * describing any duration the moment the first backoff lands. On timeout the error
 * carries the job urls, because the job is usually still running and the caller can
 * keep waiting rather than pay again.
 */
export async function awaitJob(
  binding: ModelBinding,
  job: SubmittedJob,
  deps: BindingDeps,
): Promise<Record<string, unknown>> {
  const deadlineMs = deps.pollMaxWaitMs ?? DEFAULT_POLL_MAX_WAIT_MS;
  const maxIntervalMs = deps.pollMaxIntervalMs ?? DEFAULT_POLL_MAX_INTERVAL_MS;
  const backoff = deps.pollBackoff ?? DEFAULT_POLL_BACKOFF;
  const now = deps.now ?? ((): number => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const headers = requestHeaders(binding, deps);

  const startedAt = now();
  let interval = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let polls = 0;

  for (;;) {
    const elapsed = now() - startedAt;
    const outOfAttempts = deps.pollAttempts !== undefined && polls >= deps.pollAttempts;
    if (elapsed >= deadlineMs || outOfAttempts) {
      throw new HarnessError(
        "media_provider_error",
        `${binding.provider}: '${binding.model}' did not finish within ${String(Math.round(elapsed))} ms ` +
          `(poll.maxWaitMs = ${String(deadlineMs)}${outOfAttempts ? `, pollAttempts = ${String(deps.pollAttempts)}` : ""}). ` +
          "The job is probably still running: keep the run and await it again, or raise maxWaitMs.",
        {
          provider: binding.provider,
          model: binding.model,
          deadlineMs,
          elapsedMs: Math.round(elapsed),
          polls,
          statusUrl: job.statusUrl,
          responseUrl: job.responseUrl,
        },
      );
    }

    polls += 1;
    const poll = await tryFetch("poll", binding, deps, job.statusUrl, { headers });
    if (!poll.ok) {
      const detail = await safeText(poll);
      throw new HarnessError(
        "media_provider_error",
        `${binding.provider}: poll — HTTP ${String(poll.status)}${detail === "" ? "" : ` ${detail}`}`,
        { provider: binding.provider, model: binding.model, status: poll.status, hop: "poll" },
      );
    }
    const status = String((await readObject(poll, binding, "status"))["status"] ?? "").toUpperCase();
    if (status === "COMPLETED" || status === "SUCCEEDED" || status === "OK") {
      const result = await tryFetch("result", binding, deps, job.responseUrl, { headers });
      if (!result.ok) {
        // The vendor's body is the diagnosis: `HTTP 422` alone sent one integrator
        // looking at their own code for an hour.
        const detail = await safeText(result);
        throw new HarnessError(
          "media_provider_error",
          `${binding.provider}: result — HTTP ${String(result.status)}${detail === "" ? "" : ` ${detail}`}`,
          { provider: binding.provider, model: binding.model, status: result.status, hop: "result" },
        );
      }
      return await readObject(result, binding, "result");
    }
    if (status === "FAILED" || status === "CANCELLED" || status === "ERROR") {
      const detail = await safeText(await tryFetch("result", binding, deps, job.responseUrl, { headers }));
      throw new HarnessError(
        "media_provider_error",
        `${binding.provider}: job ${status.toLowerCase()}${detail === "" ? "" : ` — ${detail}`}`,
        {
          provider: binding.provider,
          model: binding.model,
          status,
          hop: "job",
        },
      );
    }
    await sleep(interval);
    interval = Math.min(maxIntervalMs, Math.round(interval * backoff));
  }
}

async function downloadBytes(outcomeUrl: string, binding: ModelBinding, deps: BindingDeps): Promise<{ bytes: Uint8Array; mime: string }> {
  const response = await tryFetch("download", binding, deps, outcomeUrl);
  if (!response.ok) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: '${binding.model}' answered with a url that could not be fetched — HTTP ${String(response.status)}`,
      { provider: binding.provider, model: binding.model, status: response.status, hop: "download" },
    );
  }
  const declared = response.headers.get("content-type") ?? "";
  const mime = declared.split(";")[0]?.trim();
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    mime: mime === undefined || mime === "" ? defaultMime(binding.capability) : mime,
  };
}

/**
 * A truncated clip is a vendor bug that surfaces in AVPlayer hours later, so it is worth
 * one box read here: a 5 s request answered with 2 s is not rounding, it is a clip the
 * product cannot show. Only fires on mp4 (a GIF has no duration box) and only below half
 * the request, because vendors legitimately round a frame or two.
 */
function assertRequestedDuration(ctx: BindingCtx, bytes: Uint8Array, binding: ModelBinding): void {
  if (binding.capability !== "video") return;
  const requested = explicitSeconds(ctx);
  if (requested === undefined || requested < 2) return;
  const deliveredMs = mp4DurationMs(bytes);
  if (deliveredMs === undefined) return;
  if (deliveredMs >= requested * 1_000 * 0.5) return;
  throw new HarnessError(
    "media_provider_error",
    `${binding.provider}: '${binding.model}' was asked for ${String(requested)} s and returned ${(deliveredMs / 1_000).toFixed(1)} s. ` +
      "The clip is shorter than half the request, which is not rounding — check the request's duration field or the model's limits.",
    { provider: binding.provider, model: binding.model, requestedSec: requested, deliveredMs, hop: "duration" },
  );
}

/** Inputs with a reachable url, or a typed error naming what to supply. */
async function resolveInputs(binding: ModelBinding, ctx: BindingCtx, deps: BindingDeps): Promise<BindingCtx> {
  assertInput(binding, ctx);
  const inputs = ctx.attachments ?? (ctx.attachment === undefined ? [] : [ctx.attachment]);
  if (inputs.length === 0) return ctx;

  const resolved: Attachment[] = [];
  for (const input of inputs) {
    const url = await resolvedUrl(input, deps);
    if (url === undefined) {
      const field = fieldName(attachmentField(binding, input.modality)) ?? "a url field";
      // Two different situations, two different fixes: no hook at all, versus a hook that
      // was handed nothing because this id holds no bytes.
      const advice =
        deps.getUrl === undefined
          ? `give the harness an \`upload\` hook (falStorage() does it), supply \`getUrl\`, or pass \`url\``
          : "an upload hook is configured, but the blob store has no bytes for that id — pass the artifact id of a stored artifact, or give the attachment a `url`";
      throw new HarnessError(
        "media_invalid",
        `binding ${describe(binding)} needs a reachable URL for '${input.id}': ${input.modality} has none. ` +
          `${binding.provider} takes \`${field}\`, not inline bytes — ${advice}.`,
        { id: input.id, modality: input.modality, provider: binding.provider, fetched: 0 },
      );
    }
    resolved.push(url === input.url ? input : { ...input, url });
  }
  return { ...ctx, attachments: resolved, attachment: resolved[0] };
}

/** The request, ready to send: what `sync` posts and what `queue` submits. */
export interface PreparedInvoke {
  binding: ModelBinding;
  ctx: BindingCtx;
  body: Record<string, unknown>;
  endpoint: string;
  headers: Record<string, string>;
}

export async function prepareInvoke(
  binding: ModelBinding,
  ctx: BindingCtx,
  deps: BindingDeps,
): Promise<PreparedInvoke> {
  assertBinding(binding);
  const resolved = await resolveInputs(binding, ctx, deps);
  return {
    binding,
    ctx: resolved,
    body: bindingBody(binding, resolved),
    endpoint: bindingEndpoint(binding, deps.baseUrl),
    headers: requestHeaders(binding, deps),
  };
}

/**
 * Submit and return the handle, without waiting. This is the seam a serverless
 * deployment needs: a media job is minutes, an HTTP request is not.
 */
export async function submitInvoke(prepared: PreparedInvoke, deps: BindingDeps): Promise<SubmittedJob> {
  const job = await post(prepared.endpoint, prepared.body, prepared.headers, prepared.binding, deps);
  return jobHandles(job, prepared.endpoint, prepared.binding);
}

/** The half that turns a vendor response into an outcome: paths, quantity, money, bytes. */
export async function outcomeFromResponse(
  prepared: PreparedInvoke,
  response: Record<string, unknown>,
  deps: BindingDeps,
): Promise<BindingOutcome> {
  const { binding, ctx } = prepared;
  const hit = firstResultPath(response, binding.result_paths);
  if (hit === undefined) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: '${binding.model}' returned no value at any of ${binding.result_paths.join(", ")} — result_paths does not describe this vendor's response`,
      { provider: binding.provider, model: binding.model, resultPaths: binding.result_paths },
    );
  }

  const quantity =
    binding.unit === "megapixel"
      ? (outputMegapixels(response, hit.path) ?? billedQuantity(binding.unit, ctx))
      : billedQuantity(binding.unit, ctx);
  const costMicros = bindingCostMicros(binding.unit, binding.price_micros_per_unit, quantity);
  const providerCostUsd = receiptUsd(response);
  const base = {
    ...(providerCostUsd === undefined ? {} : { providerCostUsd }),
    provider: binding.provider,
    model: binding.model,
    unit: binding.unit,
    quantity,
    costMicros,
    response,
    path: hit.path,
  };

  if (!BINARY[binding.capability]) return { ...base, text: hit.value };

  if (!looksLikeUrl(hit.value)) {
    throw new HarnessError(
      "media_provider_error",
      `${binding.provider}: '${binding.model}' is a '${binding.capability}' binding but '${hit.path}' resolved to '${hit.value.slice(0, 120)}', which is not a URL`,
      { provider: binding.provider, model: binding.model, path: hit.path },
    );
  }
  if (deps.download !== true) return { ...base, url: hit.value };
  const { bytes, mime } = await downloadBytes(hit.value, binding, deps);
  assertRequestedDuration(ctx, bytes, binding);
  return { ...base, url: hit.value, bytes, mime };
}

/** Run one binding: `sync`/`queue`, result paths, micro-dollars — and no vendor. */
export async function invokeBinding(
  binding: ModelBinding,
  ctx: BindingCtx,
  deps: BindingDeps,
): Promise<BindingOutcome> {
  const prepared = await prepareInvoke(binding, ctx, deps);
  const response =
    binding.transport === "queue"
      ? await awaitJob(binding, await submitInvoke(prepared, deps), deps)
      : await syncTransport(prepared.endpoint, prepared.body, prepared.headers, binding, deps);
  return await outcomeFromResponse(prepared, response, deps);
}

/**
 * The media kind a capability produces — or, for `stt` and `video_understanding`,
 * the kind it read. Used for the `media.generated` event and the CLI's JSON, so
 * one place decides it.
 */
export function capabilityModality(capability: ModelCapability, attachment?: Attachment): Modality {
  switch (capability) {
    case "image":
      return "image";
    case "video":
      return "video";
    case "tts":
    case "stt":
      return "audio";
    case "video_understanding":
      return attachment?.modality ?? "video";
  }
}

/** The table `leftspin describe` prints — the local equivalent of the App Harness's `GET /v1/models`. */
export interface BindingSummary {
  capability: ModelCapability;
  provider: string;
  model: string;
  transport: BindingTransport;
  unit: BillingUnit;
  price_micros_per_unit: number;
  available: boolean;
  reason: string | null;
}

export function summarizeBindings(
  bindings: readonly ModelBinding[],
  env: Record<string, string | undefined> = process.env,
): BindingSummary[] {
  return bindings.map((binding) => {
    const envName = binding.auth.env;
    const missing = nonEmpty(binding.auth.header) && nonEmpty(envName) && !nonEmpty(env[envName]);
    return {
      capability: binding.capability,
      provider: binding.provider,
      model: binding.model,
      transport: binding.transport,
      unit: binding.unit,
      price_micros_per_unit: binding.price_micros_per_unit,
      available: !missing,
      reason: missing ? `missing ${envName}` : null,
    };
  });
}
