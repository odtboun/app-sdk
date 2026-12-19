/**
 * The public contract.
 *
 * Everything the runtime and any other implementation must agree on lives here.
 * Two rules keep this file honest:
 *
 *   1. No type in this file may be added to without a conformance case in `test/`.
 *   2. Nothing here may describe behaviour that is not testable from `node --test`.
 */

import type { BindingParams, BillingUnit, ModelBinding, ModelCapability } from "./media/bindings.ts";
import type { MediaPricing } from "./media/pricing.ts";

// ---------------------------------------------------------------------------
// Task shapes (T1–T9). Naming them is what stops the loop special-casing verticals.
// ---------------------------------------------------------------------------

export type Shape =
  | "extract"
  | "media"
  | "converse"
  | "plan"
  | "research"
  | "transact"
  | "ui"
  | "batch";

export type Trigger = "user" | "event" | "heartbeat";

export type RunStatus = "ok" | "error" | "aborted" | "waiting";

// ---------------------------------------------------------------------------
// Events — the only thing a caller observes, and the only thing the journal stores.
// ---------------------------------------------------------------------------

export type Event =
  | {
      t: "run.start";
      runId: string;
      shape: Shape;
      trigger: Trigger;
      /** sha256 of the app prefix bytes. Identical across every user of the app. */
      appPrefixHash: string;
      /** sha256 of the per-user block, or null when no user was supplied. */
      userBlockHash: string | null;
    }
  | {
      t: "media.generated";
      /**
       * Metadata only. The bytes live in a blob store; an event that carried them
       * would put a megabyte in the journal and break MEDIA.md invariant 2.
       */
      data: {
        id: string;
        modality: Modality;
        mime: string;
        provider: string;
        model: string;
        costMicroUsd: number;
        /** The tool that produced it, when it came from a tool call. */
        tool?: string;
      };
    }
  | { t: "step.start"; step: number }
  | { t: "text.delta"; text: string }
  | {
      t: "tool.call";
      /** Local loop call id; for a hosted run this is the engine's `call_id`. */
      id: string;
      /** Local loop tool name; for a hosted run this is the engine's `tool`. */
      name: string;
      args: unknown;
      /** Hosted runs: the engine's `call_id` (same as `id` on the remote surface). */
      callId?: string;
      /** Hosted runs: `http` or `client`. */
      executor?: string;
      /** Hosted runs: `idempotent`, `reconcilable` or `unreconcilable`. */
      mode?: string;
    }
  | {
      t: "tool.result";
      id: string;
      ok: boolean;
      output?: unknown;
      error?: string;
      /** True when the result came from the journal instead of a fresh execution. */
      replayed?: boolean;
    }
  | {
      /** Hosted runs only: a tool call finished (`tool.completed` on the wire). */
      t: "tool.completed";
      callId: string;
      tool: string;
      result: unknown;
      costMicros?: number;
      /** True when a reconcilable tool's result was recovered instead of executed. */
      reconciled?: boolean;
    }
  | {
      /** Hosted runs only: a tool call failed (`tool.failed` on the wire). */
      t: "tool.failed";
      callId: string;
      tool: string;
      error: string;
    }
  | {
      t: "run.metrics";
      ttftMs: number | null;
      steps: number;
      tokensIn: number;
      tokensOut: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      costUsd: number;
      appPrefixHash: string;
      userBlockHash: string | null;
      /**
       * Character-count estimate of the prefix, not a tokenizer result. Provider
       * usage is authoritative; this exists so a cost regression is visible before
       * a provider bill arrives.
       */
      prefixTokensEst: number;
      shape: Shape;
    }
  | { t: "run.end"; status: RunStatus; reason?: string; output?: unknown };

export type EventType = Event["t"];

/** Events that survive a crash at a step boundary must be included here. */
export const JOURNAL_EVENT_TYPES: readonly EventType[] = [
  "run.start",
  "step.start",
  "tool.call",
  "tool.result",
  "media.generated",
  "run.metrics",
  "run.end",
] as const;

// ---------------------------------------------------------------------------
// Media. Normative shapes live in docs/MEDIA.md; this is the TypeScript form.
//
// The one rule: **bytes never enter the prefix**, and never enter the journal
// either. An attachment is a reference plus metadata; the bytes sit in a blob
// store that the caller owns (a directory, an object store, the runtime).
// ---------------------------------------------------------------------------

export type Modality = "image" | "audio" | "video";

/**
 * A reference to one image, audio file or clip.
 *
 * `duration_ms` is snake_case on purpose: it is the field name in the wire
 * contract, and renaming it here would mean two names for one thing.
 */
export interface Attachment {
  /** Stable reference — a content hash, an artifact id, or an opaque key. */
  id: string;
  modality: Modality;
  mime: string;
  /** Shown to the model in the tail block; falls back to `id`. */
  name?: string;
  /** Size in bytes, when known. */
  bytes?: number;
  width?: number;
  height?: number;
  duration_ms?: number;
  /** Set when the media is already fetchable: an adapter may send this instead of bytes. */
  url?: string;
}

/**
 * A piece of message content. Text-only messages keep `content: string`, so the
 * wire format of every existing request is unchanged.
 */
export type ContentPart = { type: "text"; text: string } | { type: "attachment"; ref: string };

/** What a media provider can do. See docs/MEDIA.md §6. */
export interface MediaCapabilities {
  image: boolean;
  video: boolean;
  /** video -> text. The route that lets a chat workflow understand a clip. */
  videoUnderstanding: boolean;
  transcribe: boolean;
  speech: boolean;
}

/** What a *text* provider accepts on the wire. See docs/MEDIA.md §5. */
export interface MediaInputCapabilities {
  image: boolean;
  audio: boolean;
  video: boolean;
}

/**
 * An attachment plus provenance and cost, so generated media can be fed back in
 * as the next turn's input.
 */
export interface MediaResult extends Attachment {
  provider: string;
  model: string;
  /** The provider's own unit, converted to micro-dollars. MEDIA.md §8. */
  costMicroUsd: number;
  prompt?: string;
  /**
   * Which shape of video generation produced this clip: text-to-video,
   * image-to-video or video-to-video (docs/MEDIA.md §6). Absent for anything
   * that is not a generated clip.
   */
  mode?: VideoMode;
}

/** The three shapes `generateVideo` can take. */
export type VideoMode = "text-to-video" | "image-to-video" | "video-to-video";

export interface Transcription {
  text: string;
  durationMs: number;
}

/**
 * Binary out is a separate provider class, called from a tool (here) or a
 * workflow step (in the runtime), so it inherits durability and exactly-once
 * accounting.
 */
export interface MediaProvider {
  readonly name: string;
  readonly capabilities: MediaCapabilities;
  generateImage(req: {
    prompt: string;
    negativePrompt?: string;
    width?: number;
    height?: number;
    seed?: number;
  }): Promise<MediaResult>;
  generateVideo(req: {
    prompt: string;
    durationSec?: number;
    aspect?: "16:9" | "9:16" | "1:1";
    reference?: Attachment;
  }): Promise<MediaResult>;
  /**
   * video -> text (docs/MEDIA.md §5). The route that lets a chat workflow
   * understand a clip it cannot see: `prompt` is the question or the caption
   * instruction. A provider that cannot do this throws
   * `HarnessError("media_unsupported")` naming itself, before any spend.
   */
  understandVideo(req: { attachment: Attachment; prompt: string; detailed?: boolean }): Promise<Transcription>;
  transcribe(req: { attachment: Attachment }): Promise<Transcription>;
  speak(req: { text: string; voice?: string }): Promise<MediaResult>;
}

/**
 * One binding call, outside the model loop (`docs/MODEL_BINDINGS.md` §5).
 *
 * `attachment` is the input; `params` is what the caller knows that the
 * attachment does not (an aspect, a duration, a voice). `binding` overrides the
 * configured table for this call — the CLI's `--binding`, and the reason a model
 * can be added without touching this package.
 */
export interface InvokeRequest {
  prompt?: string;
  attachment?: Attachment;
  /**
   * Several inputs, in order — a multi-reference edit sends all of them when the
   * binding maps an array field. `attachment` is `attachments[0]` when both are set.
   */
  attachments?: Attachment[];
  params?: BindingParams;
  /** Resume a previous invoke: same id, same args, no second charge. */
  runId?: string;
  /** This call's job deadline, overriding the harness's `poll`. */
  poll?: PollOptions;
  /**
   * `false` submits a queue job and returns a handle instead of waiting for it —
   * the seam a serverless deployment needs, because a media job is minutes and an
   * HTTP request is not. Call `invoke` again with the same `runId` to continue it.
   */
  wait?: boolean;
  /**
   * A ceiling for THIS call. Media prices are predictable (`unit × quantity`), so this
   * is checked before the submit: a 10 s clip at $0.40/s is $4.00, and nothing should
   * discover that after the vendor has charged for it.
   */
  budget?: Budget;
  /**
   * Whether to copy the result into the blob store. `always` (default) is what a
   * caller wants when the bytes are the product; `lazy` keeps the vendor URL and
   * fetches on `blob(id)`; `never` stores nothing and returns only the URL.
   */
  download?: DownloadPolicy;
  binding?: ModelBinding;
}

/**
 * What one binding call produced. Text **or** bytes, never both, plus what it
 * cost. The runtime's wire form is snake_case (`artifact_id`, `cost_micros`);
 * this is its TypeScript spelling (§12 of `docs/MEDIA.md`).
 */
/** Several media steps in one run: one journal row for what a gallery cost. */
export interface InvokeAllRequest extends InvokeRequest {
  /** How many. Default 1. */
  count?: number;
  /** How many at once. Default 2 — media jobs are slow, and the cap is the point. */
  concurrency?: number;
}

export type InvokeAllItem =
  | { ok: true; index: number; value: InvokeResult }
  | { ok: false; index: number; error: { code: string; message: string } };

export interface InvokeAllResult {
  runId: string;
  items: InvokeAllItem[];
  succeeded: number;
  failed: number;
  totalCostMicros: number;
  /** True when every item was served from the journal. */
  replayed: boolean;
}

/** What the journal says was spent, by unit — a media app's quotas are unit-shaped. */
export interface UsageSummary {
  runs: number;
  since?: number;
  userId?: string;
  units: Record<string, number>;
  mediaCostMicros: number;
  llmCostMicros: number;
  costMicros: number;
  tokens: { in: number; out: number; cacheRead: number; cacheWrite: number };
}

/** What a run is doing, from the journal. */
export interface RunStatusView {
  runId: string;
  status: "pending" | "running" | "ok" | "error" | "missing";
  capability?: string;
  model?: string;
  reason?: string;
  job?: InvokeJob;
  submittedAt?: number;
  ageMs?: number;
  /** Present when the run finished. */
  result?: InvokeResult;
}

/** Where a submitted job can be found later. Journaled, so a restart can resume it. */
export interface InvokeJob {
  statusUrl: string;
  responseUrl: string;
  requestId?: string;
}

export interface InvokeResult {
  /** The run this call was journaled under. Pass it back to replay instead of paying. */
  runId: string;
  /** `pending` means submitted, not done: keep the runId and await it. */
  status?: "ok" | "pending";
  /** Present when `status` is `pending`. */
  job?: InvokeJob;
  capability: ModelCapability;
  provider: string;
  model: string;
  unit: BillingUnit;
  /** How many units were billed: images, seconds, minutes or thousands of characters. */
  quantity: number;
  costMicros: number;
  /** The vendor's own receipt, when it returned one. Never a substitute for `costMicros`. */
  providerCostUsd?: number;
  /** What the pre-flight check estimated, whether or not a ceiling was set. */
  estimateMicros?: number;
  /** Present when the model answers text. */
  text?: string;
  /** Present when it answers bytes: the artifact id the bytes were stored under. */
  artifactId?: string;
  mime?: string;
  /** The vendor's own url for the result, when it answered with one. */
  url?: string;
  /** True when the journal already held this call and nothing was spent again. */
  replayed: boolean;
}

/**
 * Where attachment bytes live. Deliberately tiny: the harness never invents
 * storage, it asks the caller. A `MemoryBlobStore` and a directory store ship in
 * `src/media/blobs.ts`.
 */
export interface BlobStore {
  get(id: string): Promise<Uint8Array | undefined> | Uint8Array | undefined;
  put?(id: string, data: Uint8Array): Promise<void> | void;
}

/**
 * Bytes in, a reachable URL out. `bytes` is undefined when the attachment has no bytes
 * in the blob store — return undefined then, or mint a URL some other way.
 */
export type Uploader = (
  attachment: Attachment,
  bytes: Uint8Array | undefined,
) => Promise<string | undefined> | string | undefined;

/** Turns a clip into image attachments. The caller's pipeline, never bundled. */
export type FrameExtractor = (attachment: Attachment) => Promise<Attachment[]>;

/** Defaults from docs/MEDIA.md §7. Every field is overridable. */
export interface MediaLimits {
  maxAttachments: number;
  maxBytesPerAttachment: number;
  maxBytesTotal: number;
}


// ---------------------------------------------------------------------------
// Provider contract. Adapters normalise their wire format into ChatEvent.
// ---------------------------------------------------------------------------

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  /**
   * Text, or text plus attachment references. A string stays a string for the
   * text-only case so the wire format of every existing request is unchanged.
   */
  content: string | ContentPart[];
  /** Set on role:"tool" messages. */
  toolCallId?: string;
  toolName?: string;
  /** Set on role:"assistant" messages that requested tools. */
  toolCalls?: Array<{ id: string; name: string; args: string }>;
}

/**
 * One ordered chunk of the system prompt. `breakpoint: true` marks the end of a
 * cacheable segment — Anthropic reads it as `cache_control`, OpenAI ignores it
 * (its caching is automatic above a token threshold) but the byte order is the
 * same, which is the whole point.
 */
export interface CacheSegment {
  text: string;
  breakpoint?: boolean;
}

export type ToolExecutor = "http" | "client";

/**
 * A tool declaration from `tools/<name>.yaml` or `defineAppContext`.
 *
 * Only `name`, `description` and `schema` reach the model and the prompt prefix
 * (`docs/AGENT_TOOL_CALLS.md`). The hosted execution fields are preserved for
 * `leftspin push` and ignored by the local loop, whose handlers are code.
 */
export interface ToolSchema {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  /**
   * O5: inline this schema in the app prefix. Declared in `tools/<name>.yaml`,
   * never in code — anything that changes prefix bytes has to be a file, so the
   * hash stays a function of the app context and not of a deploy.
   */
  hot?: boolean;
  /** Hosted execution: `http` (default) calls an endpoint; `client` parks the run. */
  executor?: ToolExecutor;
  /** HTTPS endpoint for an `http` tool. Ignored by the local loop. */
  endpoint?: string;
  /** Name of an app secret used as the HMAC shared secret; never the value. */
  secret?: string;
  /** Hosted per-call timeout in milliseconds. */
  timeout_ms?: number;
  /** Hosted cap on the tool result size in bytes. */
  max_result_bytes?: number;
  /** `true` or `"always"` gates the hosted call behind a human approval. */
  approval?: boolean | "always";
  /** Optional hosted per-call metering price, in micro-dollars. */
  cost_micros?: number;
}

/**
 * `json_object` asks for parseable JSON and says nothing about its shape. `json_schema`
 * asks the provider to constrain generation to a schema, which is strictly better where
 * it exists — and silently absent from some providers, so the capability is declared on
 * the provider and checked before the request.
 */
export type ResponseFormat =
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: { name: string; schema: Record<string, unknown>; strict?: boolean };
    };

export interface Contract {
  /** The shape the answer must have. Same subset as tool schemas: fails closed. */
  schema: Record<string, unknown>;
  /** Name reported to providers that require one. Default `"output"`. */
  name?: string;
  /**
   * Extra model calls allowed to fix an invalid answer. `0` or `1`; default `1`.
   * More than one is a loop that spends money to avoid a schema you could state better.
   */
  repair?: 0 | 1;
  /**
   * Ask the provider to constrain generation too, when it can (`json_schema`).
   * Default `true`. Set `false` to measure how much the provider helps.
   */
  responseFormat?: boolean;
}

export interface ChatRequest {
  model: string;
  /** Cache segments, in order. Concatenating them yields the system prompt. */
  system: CacheSegment[];
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: ResponseFormat;
  /**
   * The attachments this request's content parts may reference. Metadata only:
   * an adapter resolves `ref` → attachment → native part, and reads the bytes
   * from `blobs` when it needs them inline.
   */
  attachments?: Attachment[];
  /** Where the inline bytes come from. Absent means url-only or metadata-only. */
  blobs?: BlobStore;
  /** Always true: the harness never issues a non-streaming call. */
  stream: true;
}

export type ChatEvent =
  | { t: "text"; text: string }
  | {
      t: "tool.delta";
      /** Provider-assigned block index; fragments for one call share it. */
      index: number;
      id?: string;
      name?: string;
      argsFragment?: string;
    }
  | {
      t: "usage";
      /**
       * Invariant, enforced by every adapter: these four are disjoint.
       *
       *   tokensIn  = uncached input tokens
       *   cacheRead = input tokens served from cache
       *   cacheWrite = input tokens written to cache
       *
       * Providers disagree about whether their `prompt_tokens` includes cached
       * tokens (OpenAI: yes; Anthropic: no), so normalising here is what keeps
       * cost arithmetic and cache-hit rate correct across all of them.
       */
      tokensIn: number;
      tokensOut: number;
      cacheRead: number;
      cacheWrite: number;
      /**
       * What the provider says it will bill, in USD. Present only when the provider
       * reports it (OpenRouter does, via `usage.cost`); absent, never zero — a false
       * zero in a cost report is worse than a null.
       */
      providerCostUsd?: number;
      /** Reasoning models: the part of `tokensOut` spent thinking. */
      reasoningTokens?: number;
    }
  | { t: "done"; finishReason: "stop" | "tool_calls" | "length" | "error" };

/**
 * Prices are USD per **million** tokens. Integer prices make the cost arithmetic
 * exact: tokens × USD/Mtok is already micro-dollars, so no float ever accumulates
 * into a wrong total.
 */
export interface Pricing {
  inputPerMTok: number;
  cachedInputPerMTok: number;
  outputPerMTok: number;
  /** Defaults to inputPerMTok. Anthropic charges 1.25× for a 5-minute write. */
  cacheWritePerMTok?: number;
  /** Provider-side minimum prefix length before caching engages, in tokens. */
  minCacheableTokens?: number;
}

export interface Provider {
  /**
   * Which `responseFormat` this adapter can actually send. Declared rather than
   * discovered: an adapter that ignores a field the caller set is the bug, so the
   * harness refuses the request instead.
   */
  responseFormat?: { jsonObject: boolean; jsonSchema: boolean };
  name: string;
  /** Used when neither the run nor the app context names a model. */
  defaultModel?: string;
  pricing: Pricing;
  /**
   * What this provider accepts as *input*. Absent means "text only", which is
   * what keeps an adapter that has not been updated failing closed rather than
   * silently dropping an attachment.
   */
  media?: MediaInputCapabilities;
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent>;
  countTokens?(text: string): number;
}

// ---------------------------------------------------------------------------
// Journal records.
// ---------------------------------------------------------------------------

export interface RunInit {
  runId: string;
  appId: string;
  userId?: string;
  shape: Shape;
  trigger: Trigger;
  /** sha256 of the canonical user input. Never the input itself, unless wireBytes. */
  inputHash: string;
  appPrefixHash: string;
  userBlockHash: string | null;
  prefixTokensEst: number;
  model: string;
  startedAt: number;
  /** Set when a trimmed or re-packaged run continues an earlier one (O-lineage). */
  parentRunId?: string;
  /**
   * The package version that wrote the run. Recorded so "which build produced this?"
   * survives an upgrade — the question you always ask first when old runs behave oddly.
   */
  harnessVersion?: string;
  /** sha256 of the app context files, so a prompt edit is attributable. */
  configHash?: string;
}

/**
 * Written **before** a tool executes. This row is the difference between
 * "exactly once" and "probably once": a crash between intent and result is
 * recoverable only because the intent exists.
 */
export interface ToolIntent {
  runId: string;
  step: number;
  callId: string;
  tool: string;
  /**
   * The arguments as the model produced them, not just their hash. Replaying a
   * run rebuilds the request from the log, so the payload has to be in the log.
   */
  args: unknown;
  argsHash: string;
  /** sha256(runId, step, tool, args) — stable across replays, so effects dedupe. */
  idempotencyKey: string;
  createdAt: number;
}

export interface ToolResultRecord {
  runId: string;
  step: number;
  callId: string;
  tool: string;
  ok: boolean;
  output?: unknown;
  error?: string;
  idempotencyKey: string;
  durationMs: number;
  createdAt: number;
  /** True when the value came from `tool.reconcile()` rather than `tool.run()`. */
  reconciled?: boolean;
}

export interface StepRecord {
  runId: string;
  step: number;
  model: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicroUsd: number;
  /** The provider's own receipt for this step, when it returns one. */
  providerCostMicroUsd?: number;
  /** Reasoning tokens billed inside `tokensOut`, when the provider reports them. */
  reasoningTokens?: number;
  /**
   * The tool calls this step asked for, parsed. Recorded because a consumer asking
   * "what did the model do with this money?" should not have to re-derive it from the
   * event stream, and because a resumed run rebuilds the turn from the record.
   */
  toolCalls?: Array<{ id: string; name: string; args: unknown }>;
  ttftMs: number | null;
  durationMs: number;
  finishReason: string | null;
  /**
   * The assistant text this step produced. Stored because a resumed run has to
   * rebuild the conversation, and a step that produced no tool calls has no
   * other record of what it said.
   */
  text?: string;
  textHash?: string;
}

export interface RunRecord {
  init: RunInit;
  status: RunStatus | null;
  reason?: string;
  output?: unknown;
  steps: StepRecord[];
  intents: ToolIntent[];
  results: ToolResultRecord[];
  endedAt?: number;
  /** Present only when requested via `getRun(id, { events: true })`. */
  events?: Event[];
  /** The exact bytes sent, when `journal.wireBytes` is on (O11). */
  wireBytes?: string;
}

export interface Store {
  /** Idempotent on runId: creating the same run twice is a no-op. */
  createRun(init: RunInit): Promise<void>;
  appendEvents(runId: string, events: Event[], now: number): Promise<void>;
  putIntent(intent: ToolIntent): Promise<void>;
  putResult(result: ToolResultRecord): Promise<void>;
  putStep(step: StepRecord): Promise<void>;
  getRun(runId: string, opts?: { events?: boolean }): Promise<RunRecord | null>;
  listRuns(opts?: { limit?: number }): Promise<RunInit[]>;
  /** Terminal state. Writes status, reason, output, endedAt in one transaction. */
  finishRun(runId: string, patch: {
    status: RunStatus;
    reason?: string;
    output?: unknown;
    endedAt: number;
    wireBytes?: string;
  }): Promise<void>;
  /** Release handles. Called by `harness.close()`. */
  close?(): void;
}

// ---------------------------------------------------------------------------
// Tools.
// ---------------------------------------------------------------------------

/**
 * Declared reconciliation mode. This is not documentation, it is the crash
 * recovery policy, and the harness refuses to guess:
 *
 *   idempotent     — safe to run twice. Re-executed on resume.
 *   reconcilable   — has a `reconcile(key)` lookup. Asked before any re-execute.
 *   unreconcilable — neither. A run that crashed after the intent is marked
 *                    `indeterminate` rather than risk a double effect.
 */
export type ToolMode = "idempotent" | "reconcilable" | "unreconcilable";

export interface ToolCtx {
  runId: string;
  step: number;
  callId: string;
  /** Pass this to the side effect so a retry collapses server-side. */
  idempotencyKey: string;
  signal: AbortSignal;
  log: (message: string, fields?: Record<string, unknown>) => void;
  /**
   * This run's attachments, metadata only. A media tool needs it to resolve an
   * attachment id the model passed as an argument.
   */
  attachments?: Attachment[];
  /**
   * The run's caller — the same `user` the run was started with.
   *
   * Read this instead of keeping a "current user" on the module: handlers are bound
   * once at construction, so a module-level value leaks into a concurrent request for
   * a different user, which is precisely the bug per-user isolation exists to stop.
   * One harness, many users, is the intended shape.
   */
  user?: { id: string; profile?: Record<string, unknown> };
}

export interface Tool {
  name: string;
  /**
   * Required only when the tool has **no** `tools/<name>.yaml` declaration (a
   * programmatic context). When a declaration exists it is the single source of truth
   * for what the model sees and for argument validation, and these are ignored — a
   * handler carries behaviour, not a second copy of the schema.
   */
  description?: string;
  schema?: Record<string, unknown>;
  /**
   * Only used when the declaration does not set one (and required for a programmatic
   * tool, where there is no file). Defaults to `idempotent`.
   */
  mode?: ToolMode;
  /** Default 10s. Enforced by the harness, not trusted from the tool. */
  timeoutMs?: number;
  run(args: unknown, ctx: ToolCtx): Promise<unknown>;
  /** Required when mode is "reconcilable". Returns undefined if the effect is absent. */
  reconcile?(idempotencyKey: string): Promise<unknown | undefined>;
}

// ---------------------------------------------------------------------------
// Run input / result.
// ---------------------------------------------------------------------------

export interface Budget {
  maxSteps?: number;
  maxCostUsd?: number;
}

export interface RunInput {
  input: string | Record<string, unknown>;
  user?: {
    id: string;
    /** Frozen for the run. Mutating state mid-run would invalidate the prefix. */
    profile?: Record<string, unknown>;
    /** Bounded by `limits.maxUserBlockChars` and truncated at a line boundary. */
    memory?: string;
  };
  trigger?: Trigger;
  shape?: Shape;
  /** O7: appended to the tail for this run only, allowlisted by the app context. */
  playbooks?: string[];
  /** Text attachments, appended to the tail after the input. Text only in v1. */
  artifacts?: Array<{ name: string; text: string }>;
  /**
   * Media input. Metadata only — the bytes are read from `blobs` when an adapter
   * needs them inline. Never serialised into the prefix: one `# Attachment:`
   * block per attachment is appended to the tail, after the request.
   */
  attachments?: Attachment[];
  /**
   * A JSON Schema the answer must satisfy. Stated in the tail, validated after the
   * step, repaired at most once, then failed closed (`contract_invalid`).
   */
  contract?: Contract;
  /**
   * The run this one continues, when a caller retries with a NEW runId instead of
   * resuming. A resume keeps the same runId; this exists for the retry-as-new-run shape,
   * so a journal can be walked backwards from a failure to its predecessor.
   */
  parentRunId?: string;
  budget?: Budget;
  model?: string;
  /** Resume a journaled run. Everything already committed is replayed, not repeated. */
  runId?: string;
  responseFormat?: ResponseFormat;
  temperature?: number;
  maxTokens?: number;
}

export interface RunMetrics {
  ttftMs: number | null;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Token cost. Media is priced per image/second/minute/kchar, see below. */
  llmCostUsd: number;
  /** Everything generated, transcribed or spoken during the run. */
  mediaCostUsd: number;
  /** llmCostUsd + mediaCostUsd. One number to put in a budget check. */
  costUsd: number;
  /**
   * Sum of what the providers said they would bill, when any of them said. This is
   * the receipt; `costUsd` is our estimate from a price table. They disagree the
   * moment a router sends a request to a different vendor — quote both, or quote
   * this one to a customer.
   */
  providerCostUsd?: number;
  /** Reasoning tokens across the run, when the provider reports them. */
  reasoningTokens?: number;
  appPrefixHash: string;
  userBlockHash: string | null;
  prefixTokensEst: number;
  shape: Shape;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  reason?: string;
  output: unknown;
  metrics: RunMetrics;
  /** Every event of the run, including replayed ones. */
  events: Event[];
  steps: StepRecord[];
  /** Every artifact this run produced, in order. Attachments, plus provenance. */
  artifacts: MediaResult[];
}

// ---------------------------------------------------------------------------
// App context + packaging.
// ---------------------------------------------------------------------------

export interface AppContext {
  /** Directory that was loaded, for error messages. */
  dir: string;
  /**
   * `directory` means the files are authoritative: every handler must have a
   * declaration and agree with it. `programmatic` derives declarations from the
   * handlers, which is the zero-config path.
   */
  source: "directory" | "programmatic";
  /** `app.md` body with frontmatter removed, byte-normalised. */
  systemPrompt: string;
  /** Declared tools from `tools/*.yaml|json`, schema only. */
  toolDecls: ToolSchema[];
  /**
   * Declared reconciliation mode per tool, from the same files. Not model-facing,
   * so it never enters the prefix; the harness cross-checks it against each
   * handler and refuses to run when the two disagree.
   */
  toolModes: Record<string, ToolMode>;
  /** `policy` frontmatter — guardrails, routing, output contract. */
  policy: Record<string, unknown>;
  /** Optional examples block from frontmatter. */
  examples: string;
  /** `model.default` / `model.scout` from frontmatter. */
  model: { default?: string; scout?: string };
  /** Allowlisted playbooks: `prompts/<name>.md`. */
  playbooks: Map<string, string>;
  evals: string[];
  /** sha256 over every file read, so a prompt edit changes the config hash. */
  configHash: string;
}

export interface CachePlan {
  /** The cacheable app prefix. */
  appPrefix: {
    /** System text exactly as sent. */
    bytes: string;
    /** sha256 over `{ system, tools }` — the real cacheable prefix. */
    hash: string;
    tokensEst: number;
    /** Inline tool declarations, sorted; the provider serialises them natively. */
    tools: ToolSchema[];
  };
  /** Per-user, frozen at run start. */
  userBlock: { bytes: string; hash: string } | null;
  /** This request: playbooks, user input, artifacts. Never cached. */
  tail: string;
  tailHash: string;
  /** Provider-shaped segments, breakpoints already placed. */
  segments: CacheSegment[];
  /** Tool names whose schema is inlined in the prefix. */
  inlineTools: string[];
  /** Tool names listed by name only; reachable through `load_tool` (O5). */
  cataloguedTools: string[];
}

// ---------------------------------------------------------------------------
// Harness.
// ---------------------------------------------------------------------------

export interface HarnessLimits {
  /** Default 6. */
  maxSteps: number;
  /** Default 0.25 USD per run. */
  maxCostUsd: number;
  /** Default 10_000 ms per tool call. */
  toolTimeoutMs: number;
  /** Default 4 parallel tool calls. */
  maxConcurrentTools: number;
  /** Default 4_000 chars of user block. */
  maxUserBlockChars: number;
  /** Default 5 — a runaway tool loop cannot grow the tail without bound. */
  maxStepsHardCap: number;
}

export interface JournalOptions {
  /**
   * O11: store the exact bytes sent.
   *
   * Default false. This is the difference between a journal that holds a prompt
   * and one that holds user content, so it is opt-in and documented as PII.
   */
  wireBytes?: boolean;
  /** Flush events per step instead of per event. Default true. */
  batchEvents?: boolean;
}

/**
 * How long a queue job may take and how often to ask. A GPU job is minutes, so the
 * deadline defaults to ten; the old 120 × 250 ms was ~50 s and failed every real
 * video job measured.
 */
export interface PollOptions {
  maxWaitMs?: number;
  intervalMs?: number;
  backoff?: number;
  maxIntervalMs?: number;
}

export type DownloadPolicy = "always" | "lazy" | "never";

/** What one binding call will cost, computed before it is sent. */
export interface InvokeEstimate {
  capability: ModelCapability;
  provider: string;
  model: string;
  unit: BillingUnit;
  quantity: number;
  costMicros: number;
  costUsd: number;
}

export interface HarnessOptions {
  /** App context directory, or an already-loaded context. */
  context: string | AppContext;
  provider: Provider;
  /** Default: MemoryStore. SQLite for a real journal that survives a restart. */
  store?: Store;
  /** Overrides `model.*` from `app.md`. */
  model?: { default: string; scout?: string };
  tools?: Tool[];
  limits?: Partial<HarnessLimits>;
  journal?: JournalOptions;
  /**
   * Generation, transcription and speech. When present, the four media tools
   * (`generate_image`, `generate_video`, `transcribe`, `speak`) are registered
   * for every one of them the app context declares in `tools/*.yaml`, and a
   * video attachment can be understood by it (docs/MEDIA.md §5).
   */
  media?: MediaProvider;
  /** Where attachment bytes live. Required for inline (base64) providers. */
  blobs?: BlobStore;
  /**
   * Bytes → a URL a vendor can reach. A phone's photo has no public URL, so without
   * this a media binding cannot take it (`falStorage()` is one implementation).
   * Memoised per attachment id, so N invokes of one reference upload it once.
   */
  upload?: Uploader;
  /**
   * Video in, route one of three (docs/MEDIA.md §5). Supply a hook that turns a
   * clip into image attachments and it wins: the cheapest route, and the caller's
   * pipeline owns the decoding. Without one, a media provider that declares
   * `videoUnderstanding` describes the clip in one journaled step (§5, route
   * two). With neither, video input fails closed, naming both.
   */
  frameExtractor?: FrameExtractor;
  /** Defaults from docs/MEDIA.md §8. Video understanding is priced per second of clip. */
  mediaPricing?: MediaPricing;
  /**
   * The binding table for `harness.invoke` (docs/MODEL_BINDINGS.md). One per
   * capability; a later entry for the same capability replaces an earlier one, so
   * an app's own bindings sit on top of the deployment's.
   */
  mediaBindings?: ModelBinding[];
  /** Where a binding's relative endpoint resolves. Default `https://queue.fal.run`. */
  mediaBaseUrl?: string;
  /**
   * Injected for tests, and for a provider with no HTTP surface: the mock answers
   * `mock://` in-process. Default `globalThis.fetch`.
   */
  mediaFetch?: typeof fetch;
  /** Where `auth.env` is read for a binding. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** A queue job's deadline and polling. Default: 10 min, backing off 1.5× to 5 s. */
  poll?: PollOptions;
  /** A default ceiling for `invoke`, when a call does not set its own. */
  budget?: Budget;
  /** Default `always`. See `InvokeRequest.download`. */
  download?: DownloadPolicy;
  /** Defaults from docs/MEDIA.md §7. */
  mediaLimits?: Partial<MediaLimits>;
  /** Injected clock. Only ever used for timings and journal fields, never the prefix. */
  now?: () => number;
  appId?: string;
}

export interface Harness {
  run(input: RunInput, opts?: { signal?: AbortSignal; onEvent?: (e: Event) => void }): Promise<RunResult>;
  stream(input: RunInput, opts?: { signal?: AbortSignal }): AsyncIterable<Event>;
  /** O8: a nested loop on a cheap model, returning text only. */
  scout(task: string, opts?: { maxTokens?: number; signal?: AbortSignal }): Promise<string>;
  /**
   * One model binding, outside the model loop: the same journaled step a media
   * tool gets, so a resumed run replays the artifact instead of paying twice, and
   * `leftspin call` is this method with a print statement.
   *
   * Optional because a remote harness has to reach a runtime to do it — the local
   * one always has it.
   */
  invoke?(capability: ModelCapability, request?: InvokeRequest): Promise<InvokeResult>;
  /** What a call will cost, computed before it is sent. */
  estimate?(capability: ModelCapability, request?: InvokeRequest): InvokeEstimate;
  /** N media steps in one run, with a concurrency cap and one ceiling. */
  invokeAll?(capability: ModelCapability, request?: InvokeAllRequest): Promise<InvokeAllResult>;
  /** What the journal says was spent, by unit. */
  usage?(opts?: { since?: number; userId?: string; limit?: number }): Promise<UsageSummary>;
  /** What a run is doing — `pending` means submitted and not awaited by anyone. */
  runStatus?(runId: string): Promise<RunStatusView>;
  /** Every submitted job nothing has finished. */
  pending?(opts?: { limit?: number }): Promise<RunStatusView[]>;
  /**
   * The bytes behind an artifact id, fetched on demand when `download` was `lazy`.
   * Returns `undefined` when the journal has no url for it either.
   */
  blob?(id: string): Promise<Uint8Array | undefined>;
  /** Release the journal handle. Optional because a MemoryStore has none. */
  close?(): void;
  /**
   * The loaded app context. Present locally (where the prompt lives in files) and
   * absent for a remote harness, where the runtime owns the context.
   */
  readonly context?: AppContext;
}
