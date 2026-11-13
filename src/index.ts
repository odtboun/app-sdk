/**
 * @leftspin/harness — the public surface.
 *
 * A library, not a program: you import `createHarness` into your own backend.
 * There is no daemon, no working directory, no global state, and nothing here
 * requires an account.
 */

export { createHarness, AppHarness, DEFAULT_LIMITS, type RunOptions } from "./loop/harness.ts";
export { loadAppContext, defineAppContext, CONTEXT_DIR, TOOL_MODES } from "./context/appcontext.ts";
export { buildCachePlan, HOT_TOOL_LIMIT, wireRecord, assertPrefixStable } from "./context/packager.ts";
export { parseYaml, splitFrontmatter } from "./context/yaml.ts";

export { mockProvider, scriptedProvider, cacheablePrefixChars, type MockTurn, type MockOptions } from "./providers/mock.ts";
export { openAICompatibleProvider, OPENAI_PRICING, type OpenAICompatibleOptions } from "./providers/openai.ts";
export { anthropicProvider, ANTHROPIC_PRICING, type AnthropicOptions } from "./providers/anthropic.ts";

export { memoryStore } from "./store/memory.ts";
export { sqliteStore, type SqliteStoreOptions } from "./store/sqlite.ts";

export {
  RemoteHarness,
  createRemoteHarness,
  type RemoteOptions,
  type RemoteSession,
} from "./remote/client.ts";

export { loadEvalCases, runEvals, formatEvalReport, percentile, type EvalCase, type EvalReport } from "./eval/runner.ts";
export { bench, formatBenchReport, type BenchReport, type BenchOptions } from "./eval/bench.ts";

export { validateAgainstSchema, assertSupportedSchema, formatIssues, type ValidationIssue } from "./loop/validate.ts";
export { idempotencyKey, buildToolRuntime, LOAD_TOOL, type ToolBinding, type ToolRuntime } from "./loop/tools.ts";

export { HarnessError, isHarnessError, isRetryable, type ErrorCode } from "./errors.ts";

export { canonicalJson, normalizeText, sha256Hex, hashValue, estimateTokens } from "./util/canonical.ts";
export { costMicroUsd, microToUsd, formatUsd, cacheHitRate, totalInputTokens, type Usage } from "./util/money.ts";

export type * from "./types.ts";
