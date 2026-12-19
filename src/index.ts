/**
 * leftspin-sdk — the public surface.
 *
 * A library, not a program: you import `createHarness` into your own backend.
 * There is no daemon, no working directory, no global state, and nothing here
 * requires an account.
 */

export { createHarness, AppHarness, DEFAULT_LIMITS, MODEL_INVOKE, type RunOptions } from "./loop/harness.ts";
export { loadAppContext, defineAppContext, CONTEXT_DIR, TOOL_MODES } from "./context/appcontext.ts";
export { buildCachePlan, HOT_TOOL_LIMIT, wireRecord, assertPrefixStable } from "./context/packager.ts";
export { parseYaml, splitFrontmatter } from "./context/yaml.ts";

export {
  mockProvider,
  scriptedProvider,
  cacheablePrefixChars,
  MOCK_MEDIA,
  type MockTurn,
  type MockOptions,
} from "./providers/mock.ts";
export {
  openAICompatibleProvider,
  OPENAI_PRICING,
  OPENAI_MEDIA,
  type OpenAICompatibleOptions,
} from "./providers/openai.ts";
export {
  anthropicProvider,
  ANTHROPIC_PRICING,
  ANTHROPIC_MEDIA,
  type AnthropicOptions,
} from "./providers/anthropic.ts";

export { memoryStore } from "./store/memory.ts";
export { sqliteStore, type SqliteStoreOptions } from "./store/sqlite.ts";

export {
  mockMediaProvider,
  mockBindings,
  mockBindingFetch,
  type MockMediaProvider,
  type MockMediaOptions,
} from "./media/mock.ts";
export {
  falMediaProvider,
  falModelBindings,
  falImageBinding,
  falSttBinding,
  falTtsBinding,
  falUnderstandingBinding,
  falVideoGenerationBinding,
  DEFAULT_VIDEO_GENERATION_SPEC,
  DEFAULT_VIDEO_UNDERSTANDING_SPEC,
  MARLIN_VIDEO_UNDERSTANDING_SPEC,
  DEFAULT_VIDEO_GENERATION_BINDING,
  DEFAULT_VIDEO_UNDERSTANDING_BINDING,
  MARLIN_VIDEO_UNDERSTANDING_BINDING,
  type FalBindingOptions,
  type FalOptions,
  type VideoGenerationSpec,
  type VideoUnderstandingSpec,
} from "./media/fal.ts";
export {
  BILLING_UNITS,
  DEFAULT_BILLED_SECONDS,
  MODEL_CAPABILITIES,
  assertBinding,
  billedQuantity,
  bindingBody,
  bindingCostMicros,
  bindingEndpoint,
  bindingFor,
  capabilityModality,
  firstResultPath,
  getPath,
  invokeBinding,
  mergeBindings,
  summarizeBindings,
  type BillingUnit,
  type BindingAuth,
  type BindingCtx,
  type BindingDeps,
  type BindingFields,
  type BindingOutcome,
  type BindingParams,
  type BindingSummary,
  type BindingTransport,
  type ModelBinding,
  type ModelCapability,
} from "./media/bindings.ts";
export {
  memoryBlobStore,
  directoryBlobStore,
  type MemoryBlobStore,
  type DirectoryBlobStore,
} from "./media/blobs.ts";
export { s3BlobStore, type S3Options } from "./media/s3.ts";
export {
  MEDIA_TOOLS,
  VIDEO_DESCRIBE,
  artifactId,
  isMediaTool,
  mediaProvenance,
  mediaToolHandlers,
  type MediaProvenance,
  type MediaToolOptions,
  type TranscriptionOutput,
} from "./media/tools.ts";
export {
  DEFAULT_MEDIA_LIMITS,
  MIME_ALLOWLIST,
  attachmentMeta,
  attachmentTitle,
  base64Of,
  dataUrlFor,
  imageSize,
  mimeFromExtension,
  mimeFromMagic,
  mp4DurationMs,
  validateAttachments,
} from "./media/attachments.ts";
export {
  DEFAULT_MEDIA_PRICING,
  imageCostMicroUsd,
  speechCostMicroUsd,
  transcriptionCostMicroUsd,
  videoCostMicroUsd,
  videoUnderstandingCostMicroUsd,
  type MediaPricing,
} from "./media/pricing.ts";
export { encodePng, crc32 } from "./media/png.ts";
export { encodeWav, wavDurationMs } from "./media/wav.ts";
export { encodeGif, lzwEncode } from "./media/gif.ts";

export {
  RemoteHarness,
  createRemoteHarness,
  type AgentRunOptions,
  type RemoteOptions,
  type RemoteSession,
  type RemoteToolCall,
  type ToolResultAck,
} from "./remote/client.ts";

export { loadEvalCases, runEvals, formatEvalReport, percentile, type EvalCase, type EvalReport } from "./eval/runner.ts";
export { bench, formatBenchReport, type BenchReport, type BenchOptions } from "./eval/bench.ts";

export { validateAgainstSchema, assertSupportedSchema, formatIssues, type ValidationIssue } from "./loop/validate.ts";
export { idempotencyKey, buildToolRuntime, LOAD_TOOL, type ToolBinding, type ToolRuntime } from "./loop/tools.ts";

export { HarnessError, isHarnessError, isRetryable, type ErrorCode } from "./errors.ts";

export { canonicalJson, normalizeText, sha256Hex, hashValue, estimateTokens } from "./util/canonical.ts";
export { costMicroUsd, microToUsd, formatUsd, cacheHitRate, totalInputTokens, type Usage } from "./util/money.ts";

export type * from "./types.ts";
export { falStorage, type FalStorageOptions, type UploadedFile, type Uploader } from "./media/falstorage.ts";
