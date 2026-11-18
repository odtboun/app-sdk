import { randomUUID } from "node:crypto";

import { loadAppContext } from "../context/appcontext.ts";
import { buildCachePlan } from "../context/packager.ts";
import { VERSION } from "../version.ts";
import { HarnessError, isHarnessError } from "../errors.ts";
import { DEFAULT_MEDIA_LIMITS, validateAttachments } from "../media/attachments.ts";
import {
  BILLING_UNITS,
  assertBinding,
  fetchWithRetry,
  billedQuantity,
  bindingCostMicros,
  bindingFor,
  capabilityModality,
  awaitJob,
  mergeBindings,
  outcomeFromResponse,
  prepareInvoke,
  submitInvoke,
  type BillingUnit,
  type BindingCtx,
  type BindingDeps,
  type BindingOutcome,
  type PreparedInvoke,
  type SubmittedJob,
  type ModelBinding,
  type ModelCapability,
} from "../media/bindings.ts";
import { DEFAULT_MEDIA_PRICING, videoUnderstandingCostMicroUsd, type MediaPricing } from "../media/pricing.ts";
import { VIDEO_DESCRIBE, artifactId as artifactIdFor, mediaProvenance, mediaToolHandlers } from "../media/tools.ts";
import { memoryStore } from "../store/memory.ts";
import type {
  AppContext,
  Attachment,
  BlobStore,
  CachePlan,
  ChatMessage,
  ChatRequest,
  ContentPart,
  Event,
  FrameExtractor,
  Harness,
  HarnessLimits,
  HarnessOptions,
  InvokeRequest,
  InvokeResult,
  JournalOptions,
  MediaLimits,
  MediaProvider,
  MediaResult,
  RunInput,
  RunMetrics,
  RunRecord,
  RunResult,
  RunStatus,
  RunStatusView,
  StepRecord,
  Store,
  Tool,
  ToolResultRecord,
  ToolSchema,
  Uploader,
  Contract,
  PollOptions,
  Budget,
  DownloadPolicy,
  InvokeEstimate,
  InvokeAllItem,
  InvokeAllRequest,
  InvokeAllResult,
  UsageSummary,
} from "../types.ts";
import { estimateTokens, hashValue, normalizeText, sha256Hex } from "../util/canonical.ts";
import { costMicroUsd, microToUsd, type Usage } from "../util/money.ts";
import {
  LOAD_TOOL,
  buildToolRuntime,
  executeTool,
  idempotencyKey,
  mapWithConcurrency,
  type ToolBinding,
  type ToolRuntime,
} from "./tools.ts";
import { assertSupportedSchema, formatIssues, validateAgainstSchema, type ValidationIssue } from "./validate.ts";

/**
 * The loop.
 *
 * Everything in this file follows from one constraint: a mobile app has already
 * returned to the user by the time most of this runs, so a run must be able to
 * be re-driven from its journal, and no side effect may happen twice because of
 * it. Everything else (streaming, budgets, metrics) is a consequence of that.
 *
 * The algorithm, in full:
 *
 *   while steps < maxSteps and cost < budget:
 *     provider.stream → forward text, assemble tool calls
 *     no tool calls  → the run is done
 *     tool calls     → journal intent, execute, journal result
 *     journal step   (only once its tools have run)
 *
 * Two rules that are load-bearing and easy to get wrong:
 *
 *   1. The step record is written **after** its tools ran. Writing it before
 *      means a crash loses the side effects silently: the journal says the step
 *      completed, so resume skips it and the run "succeeds" having done nothing.
 *   2. Every exit path emits exactly one `run.end`. A run whose stream dies
 *      without a terminal event leaves the client waiting forever.
 */

export const DEFAULT_LIMITS: HarnessLimits = {
  maxSteps: 6,
  maxCostUsd: 0.25,
  toolTimeoutMs: 10_000,
  maxConcurrentTools: 4,
  maxUserBlockChars: 4_000,
  maxStepsHardCap: 24,
};

export interface RunOptions {
  signal?: AbortSignal;
  onEvent?: (event: Event) => void;
}

/**
 * Where the `video.describe` step is journaled.
 *
 * **Negative on purpose.** It is not a model step: no provider call, no tokens,
 * no place in the conversation. Writing it at step 0 would make resume attach a
 * `video.describe` tool call to the assistant message of the model's first step,
 * and the model would see a tool it never called. A step number no model step can
 * take keeps it in the journal (where exactly-once lives) and out of the prompt
 * (where it would be noise). Documented in docs/MEDIA.md §12.
 */
const VIDEO_DESCRIBE_STEP = -1;

/** What `understandVideo` is asked. Fixed, so the description is reproducible. */
const VIDEO_DESCRIBE_PROMPT =
  "Describe this video for a model that cannot see it, in at most three sentences: what happens, in order, and anything a user would act on.";

/** §8's billing unit needs seconds; a clip with no `duration_ms` bills as 5 s. */
const DEFAULT_VIDEO_MS = 5_000;

/** A description is tail text on every step, so it is bounded. */
const MAX_DESCRIPTION_CHARS = 4_000;

/**
 * Where `harness.invoke` journals its one call.
 *
 * Negative for the same reason `video.describe` is (§12.9): it is not a model
 * step — no provider call, no tokens, no place in the conversation — but it costs
 * money, so it must be in the journal. `-2` keeps it out of `-1`'s slot.
 */
const INVOKE_STEP = -2;

/** The tool name an invoke is recorded under, so a journal reader can find it. */
export const MODEL_INVOKE = "model.invoke";

export async function createHarness(options: HarnessOptions): Promise<Harness> {
  const ctx = typeof options.context === "string" ? await loadAppContext(options.context) : options.context;
  return new AppHarness(ctx, options);
}

export class AppHarness implements Harness {
  readonly context: AppContext;

  private readonly provider: HarnessOptions["provider"];
  private readonly store: Store;
  private readonly limits: HarnessLimits;
  private readonly journal: JournalOptions;
  private readonly now: () => number;
  private readonly appId: string;
  private readonly model: { default: string; scout?: string };
  private readonly poll: PollOptions | undefined;
  private readonly budget: Budget | undefined;
  private readonly download: DownloadPolicy;
  /** Bytes → url, memoised: one reference sent to four models is one upload. */
  private readonly urlFor: ((attachment: Attachment) => Promise<string | undefined>) | undefined;
  private readonly runtime: ToolRuntime;
  /** Media input/output. All optional: a text-only app pays nothing for them. */
  readonly media: MediaProvider | undefined;
  private readonly blobs: BlobStore | undefined;
  private readonly frameExtractor: FrameExtractor | undefined;
  private readonly mediaLimits: MediaLimits;
  /** §8's table. Media cost is computed here, not guessed per provider. */
  private readonly mediaPricing: MediaPricing;
  /** The binding table for `invoke` (docs/MODEL_BINDINGS.md); empty means "none configured". */
  private readonly bindings: ModelBinding[];
  private readonly mediaBaseUrl: string | undefined;
  private readonly mediaFetch: typeof fetch | undefined;
  private readonly env: Record<string, string | undefined> | undefined;
  /** The prefix hash an out-of-loop invoke is journaled under. */
  private readonly prefix: { hash: string; tokensEst: number };

  constructor(context: AppContext, options: HarnessOptions) {
    this.media = options.media;
    this.blobs = options.blobs;
    this.frameExtractor = options.frameExtractor;
    this.mediaLimits = { ...DEFAULT_MEDIA_LIMITS, ...options.mediaLimits };
    this.mediaPricing = options.mediaPricing ?? DEFAULT_MEDIA_PRICING;
    this.bindings = mergeBindings(options.mediaBindings ?? []);
    this.mediaBaseUrl = options.mediaBaseUrl;
    this.mediaFetch = options.mediaFetch;
    this.env = options.env;

    // Media tools are handlers only; their declarations are `tools/*.yaml` like
    // every other tool. So we register the four for the names the context
    // actually declares — and in a programmatic context with no declarations at
    // all (the zero-config path, where declarations are derived from handlers) we
    // add all four. A handler without a declaration must never exist: a callable
    // tool the model cannot see is a bug with a bill.
    const declared = new Set(context.toolDecls.map((d) => d.name));
    const declaresAll = context.source !== "directory" && declared.size === 0;
    const mediaTools: Tool[] =
      options.media === undefined
        ? []
        : mediaToolHandlers({
            provider: options.media,
            pricing: this.mediaPricing,
            ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
          }).filter((tool) => declaresAll || declared.has(tool.name));

    const given = options.tools ?? [];
    const allTools: Tool[] = [
      ...given,
      ...mediaTools.filter((tool) => !given.some((other) => other.name === tool.name)),
    ];

    this.context = normalizeContext(context, allTools);
    this.provider = options.provider;
    this.store = options.store ?? memoryStore();
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.journal = { batchEvents: true, ...options.journal };
    this.now = options.now ?? Date.now;
    this.appId = options.appId ?? "local";

    const model = options.model ?? this.context.model;
    const chosen = model.default ?? options.provider.defaultModel ?? "";
    if (chosen === "") {
      throw new HarnessError(
        "config_invalid",
        "no model selected: set `model.default` in app.md frontmatter, pass `model` to `createHarness`, or use a provider that declares a default",
      );
    }
    this.model = { default: chosen, ...(model.scout === undefined ? {} : { scout: model.scout }) };

    // Building a plan with an empty tail validates the prefix and resolves the
    // tool layout, so a broken app context fails at construction, not at 2am.
    const probe = buildCachePlan(this.context, { input: "" }, { maxUserBlockChars: this.limits.maxUserBlockChars });
    this.prefix = { hash: probe.appPrefix.hash, tokensEst: probe.appPrefix.tokensEst };
    this.runtime = buildToolRuntime(this.context, allTools, probe);
    this.poll = options.poll;
    this.budget = options.budget;
    this.download = options.download ?? "always";
    this.urlFor = options.upload === undefined ? undefined : this.makeUrlFor(options.upload);
  }

  /** Release the journal handle, if the store has one. */
  close(): void {
    this.store.close?.();
  }

  async run(input: RunInput, opts: RunOptions = {}): Promise<RunResult> {
    const signal = opts.signal ?? new AbortController().signal;
    const limits = effectiveLimits(this.limits, input.budget);
    let plan = buildCachePlan(this.context, input, { maxUserBlockChars: limits.maxUserBlockChars });
    if (input.contract !== undefined) {
      // Fail closed on a keyword we cannot enforce, like a tool schema: a contract
      // that silently ignores `oneOf` is worse than no contract.
      assertSupportedSchema(input.contract.schema, `contract ${input.contract.name ?? "output"}`);
      if (input.contract.repair !== undefined && input.contract.repair !== 0 && input.contract.repair !== 1) {
        throw new HarnessError("config_invalid", "contract.repair is 0 or 1: more than one repair spends money to avoid stating a schema better");
      }
    }
    const runId = input.runId ?? randomUUID();
    // The boundary check (docs/MEDIA.md §7). A bad mime, too many attachments or
    // an oversized one fails here, before the run exists and before any spend.
    const attachments = input.attachments ?? [];
    validateAttachments(attachments, this.mediaLimits);
    // Route selection for video (§5) happens here too, and deliberately before
    // the run row exists: a clip nobody can resolve is a startup error, not a
    // half-born run that a later resume would try to finish. Videos the media
    // provider will describe come back in `describe`; the journaled call itself
    // happens after `run.start`, so its event lands inside the run.
    const resolved = await this.resolveAttachments(attachments);
    const effectiveAttachments = resolved.attachments;
    const events: Event[] = [];
    const pending: Event[] = [];
    const emit = (event: Event): void => {
      events.push(event);
      pending.push(event);
      opts.onEvent?.(event);
      if (this.journal.batchEvents === false) scheduleFlush();
    };

    const prior = input.runId === undefined ? null : await this.store.getRun(input.runId, { events: true });
    if (prior !== null && (prior.status === "ok" || prior.status === "waiting")) {
      // A finished run is replayed, not re-run: passing its id twice must never
      // cost a second token. A *failed* run is different — `run()` with its id
      // is a resume/retry from the journal, and committed steps are reused.
      return toResult(prior, prior.status, prior.reason, prior.output);
    }

    let ended = false;
    let terminalStatus: RunStatus = "error";
    let terminalReason: string | undefined;
    let terminalOutput: unknown;
    const stepRecords: StepRecord[] = [];
    /**
     * O11: the exact bytes sent, when `journal.wireBytes` is on. This is the only
     * way to explain "the same run cost 40% more after that prompt edit", and it
     * is off by default because it holds user content.
     */
    const wire: Array<{ step: number; request: ChatRequest }> = [];

    const flush = async (): Promise<void> => {
      if (pending.length === 0) return;
      const batch = pending.splice(0, pending.length);
      await this.store.appendEvents(runId, batch, this.now());
    };

    // `journal.batchEvents: false` writes every event as it happens. The default
    // batches at step boundaries, because the step is the durability unit that
    // matters and a write per token delta is a write per token delta.
    let flushChain: Promise<void> = Promise.resolve();
    const scheduleFlush = (): void => {
      flushChain = flushChain.then(() => flush(), () => undefined);
    };

    const recordStep = async (record: StepRecord): Promise<void> => {
      stepRecords.push(record);
      await this.store.putStep(record);
    };

    const totals = {
      tokensIn: 0,
      tokensOut: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costMicro: 0,
      /** Media is priced per image/second/minute/kchar, never in tokens. */
      mediaCostMicro: 0,
      /** Sum of provider receipts, and how many steps actually reported one. */
      providerCostMicro: 0,
      providerCostSteps: 0,
      reasoningTokens: 0,
      reasoningSteps: 0,
      steps: 0,
      ttftMs: null as number | null,
    };
    /** Every artifact this run produced, in order. Metadata only, never bytes. */
    const artifacts: MediaResult[] = [];

    const metrics = (): RunMetrics => ({
      ttftMs: totals.ttftMs,
      steps: totals.steps,
      tokensIn: totals.tokensIn,
      tokensOut: totals.tokensOut,
      cacheReadTokens: totals.cacheRead,
      cacheWriteTokens: totals.cacheWrite,
      llmCostUsd: microToUsd(totals.costMicro),
      mediaCostUsd: microToUsd(totals.mediaCostMicro),
      costUsd: microToUsd(totals.costMicro + totals.mediaCostMicro),
      ...(totals.providerCostSteps === 0 ? {} : { providerCostUsd: microToUsd(totals.providerCostMicro) }),
      ...(totals.reasoningSteps === 0 ? {} : { reasoningTokens: totals.reasoningTokens }),
      appPrefixHash: plan.appPrefix.hash,
      userBlockHash: plan.userBlock?.hash ?? null,
      prefixTokensEst: plan.appPrefix.tokensEst,
      shape: shapeOf(input),
    });

    const finish = async (status: RunStatus, reason?: string, output?: unknown): Promise<void> => {
      if (ended) return;
      ended = true;
      terminalStatus = status;
      terminalReason = reason;
      terminalOutput = output;
      emit({ t: "run.metrics", ...metrics() });
      emit({ t: "run.end", status, ...(reason === undefined ? {} : { reason }), ...(output === undefined ? {} : { output }) });
      await flush();
      await this.store.finishRun(runId, {
        status,
        ...(reason === undefined ? {} : { reason }),
        ...(output === undefined ? {} : { output }),
        endedAt: this.now(),
        ...(this.journal.wireBytes === true && wire.length > 0
          ? { wireBytes: JSON.stringify({ version: 1, requests: wire }) }
          : {}),
      });
    };

    // ---- resume ----------------------------------------------------------
    const messages: ChatMessage[] = [];
    const seenIntents = new Set<string>((prior?.intents ?? []).map((i) => i.idempotencyKey));
    const resultsByKey = new Map<string, ToolResultRecord>();
    /** Calls already announced to the event stream by the orphan-intent pass. */
    const announced = new Set<string>();
    let step = 0;

    if (prior !== null) {
      for (const record of prior.steps) totals.steps = Math.max(totals.steps, record.step + 1);
      for (const record of prior.steps) {
        accumulate(totals, record.costMicroUsd, {
          tokensIn: record.tokensIn,
          tokensOut: record.tokensOut,
          cacheRead: record.cacheReadTokens,
          cacheWrite: record.cacheWriteTokens,
        });
        const intents = prior.intents.filter((i) => i.step === record.step);
        const results = prior.results.filter((r) => r.step === record.step);
        messages.push({
          role: "assistant",
          content: record.text ?? "",
          ...(intents.length === 0
            ? {}
            : { toolCalls: intents.map((i) => ({ id: i.callId, name: i.tool, args: JSON.stringify(i.args ?? {}) })) }),
        });
        for (const result of results) {
          resultsByKey.set(result.idempotencyKey, result);
          messages.push({
            role: "tool",
            content: result.ok ? stringify(result.output) : `error: ${result.error ?? "failed"}`,
            toolCallId: result.callId,
            toolName: result.tool,
          });
        }
      }
      // ---- orphan intents ------------------------------------------------
      // An intent with no step record means the process died after journaling the call
      // and before the assistant's turn was written. The effect may have landed, so it
      // is resolved BEFORE the model is asked anything: a run must never report "ok"
      // while an effect of unknown outcome sits in its journal.
      const recordedSteps = new Set(prior.steps.map((r) => r.step));
      const answered = new Set(prior.results.map((r) => r.idempotencyKey));
      for (const intent of prior.intents) {
        if (recordedSteps.has(intent.step) || answered.has(intent.idempotencyKey)) continue;
        const binding = this.runtime.bindings.get(intent.tool) ?? null;
        const recovery = await this.recover(
          { callId: intent.callId, name: intent.tool, binding },
          intent.idempotencyKey,
          { runId, step: intent.step },
          limits,
          signal,
        );
        // Nothing landed: the effect never happened, so the model starts that step
        // again from a clean journal.
        if (recovery.kind === "execute") continue;
        if (recovery.kind === "fatal") {
          // A run whose effect cannot be resolved ends as a failed run, like the same
          // decision taken mid-loop: the caller reads a status, not a rejected promise.
          await finish("error", recovery.error.code, {
            message: recovery.error.message,
            ...recovery.error.detail,
          });
          return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
        }

        // Reconciled: the result is the durable fact, so it is journaled now. The step
        // itself is NOT advanced — the model's next turn lands on the same step, so if
        // it re-issues the same call the key matches and the journal replays it instead
        // of charging again. If it answers with text instead, the recovered result stays
        // in the journal rather than vanishing with the dead attempt.
        await this.store.putResult(recovery.result);
        prior.results.push(recovery.result);
        resultsByKey.set(recovery.result.idempotencyKey, recovery.result);
        seenIntents.add(intent.idempotencyKey);
        messages.push({
          role: "assistant",
          content: "",
          toolCalls: [{ id: intent.callId, name: intent.tool, args: JSON.stringify(intent.args ?? {}) }],
        });
        messages.push({
          role: "tool",
          content: recovery.result.ok ? stringify(recovery.result.output) : `error: ${recovery.result.error ?? "failed"}`,
          toolCallId: recovery.result.callId,
          toolName: recovery.result.tool,
        });
        announced.add(recovery.result.idempotencyKey);
        emit({
          t: "tool.result",
          id: recovery.result.callId,
          ok: recovery.result.ok,
          ...(recovery.result.ok ? { output: recovery.result.output } : { error: recovery.result.error ?? "failed" }),
          replayed: true,
        });
      }

      // Artifacts from an earlier attempt at this same run: they were paid for
      // then, so they are counted now and never generated again.
      for (const result of prior.results) {
        if (!result.ok) continue;
        const provenance = mediaProvenance(result.tool, result.output);
        if (provenance === null) continue;
        totals.mediaCostMicro += provenance.costMicroUsd;
        if (provenance.artifact !== null) artifacts.push(provenance.artifact);
        emit({
          t: "media.generated",
          data: {
            id: provenance.id,
            modality: provenance.modality,
            mime: provenance.mime,
            provider: provenance.provider,
            model: provenance.model,
            costMicroUsd: provenance.costMicroUsd,
            tool: provenance.tool,
          },
        });
      }
      step = totals.steps;
      stepRecords.push(...prior.steps);
      if (this.journal.wireBytes === true && prior.wireBytes !== undefined) {
        // A resume keeps one record of the run, not one per attempt.
        try {
          const parsed = JSON.parse(prior.wireBytes) as { requests?: Array<{ step: number; request: ChatRequest }> };
          if (Array.isArray(parsed.requests)) wire.push(...parsed.requests);
        } catch {
          // A corrupt sidecar must not stop the run; it only costs attribution.
        }
      }
      emit({
        t: "run.start",
        runId,
        shape: shapeOf(input),
        trigger: input.trigger ?? "user",
        appPrefixHash: plan.appPrefix.hash,
        userBlockHash: plan.userBlock?.hash ?? null,
      });
    } else {
      await this.store.createRun({
        runId,
        appId: this.appId,
        ...(input.user?.id === undefined ? {} : { userId: input.user.id }),
        shape: shapeOf(input),
        trigger: input.trigger ?? "user",
        inputHash: hashValue(input.input),
        appPrefixHash: plan.appPrefix.hash,
        userBlockHash: plan.userBlock?.hash ?? null,
        prefixTokensEst: plan.appPrefix.tokensEst,
        model: this.model.default,
        startedAt: this.now(),
        configHash: this.context.configHash,
        ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
        harnessVersion: VERSION,
      });
      emit({
        t: "run.start",
        runId,
        shape: shapeOf(input),
        trigger: input.trigger ?? "user",
        appPrefixHash: plan.appPrefix.hash,
        userBlockHash: plan.userBlock?.hash ?? null,
      });
    }

    // ---- video in, route two (docs/MEDIA.md §5) --------------------------
    if (resolved.describe.length > 0) {
      try {
        const notes = await this.describeVideos(resolved.describe, { runId, prior, totals, emit });
        // The description reaches the tail only: same system bytes, same tool
        // schemas, so `appPrefix.hash` is unchanged. Rebuilding the plan is how it
        // gets into the request that is about to be sent.
        plan = buildCachePlan(this.context, input, {
          maxUserBlockChars: limits.maxUserBlockChars,
          attachmentNotes: notes,
        });
      } catch (e) {
        // A media provider that failed is the run failing, not a stack trace out
        // of `run()`: one `run.end`, status error, and the reason is the code.
        const failure = abortOrHarnessError(e, signal);
        await finish(failure.code === "aborted" ? "aborted" : "error", failure.code);
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }
    }

    // ---- the loop --------------------------------------------------------
    const loaded = new Set<string>();
    let repairsLeft = 1;
    // Separate from the tool-argument budget: a contract repair is a different failure.
    let contractRepairsLeft = input.contract?.repair ?? 1;

    for (;;) {
      if (signal.aborted) {
        await finish("aborted", "aborted");
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }
      if (step >= limits.maxStepsHardCap) {
        await finish("error", "max_steps_hard_cap");
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }
      if (step >= limits.maxSteps) {
        await finish("error", "max_steps");
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }
      // Money is money: media generation counts against the same ceiling.
      if (totals.costMicro + totals.mediaCostMicro >= Math.round(limits.maxCostUsd * 1_000_000)) {
        await finish("error", "budget_exceeded");
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }

      emit({ t: "step.start", step });
      const request = await this.buildRequest(plan, input, messages, loaded, effectiveAttachments);
      if (this.journal.wireBytes === true) {
        // The blob store is a handle, not content: it never enters the sidecar.
        const { blobs: _blobs, ...recorded } = request;
        wire.push({ step, request: recorded });
      }
      const startedAt = this.now();
      let ttft: number | null = null;
      const streamed = { text: "", calls: new Map<number, { id?: string; name?: string; args: string }>() };
      let usage: Usage = { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0 };
      // The provider's own receipt and reasoning count for THIS step. Undefined means
      // "not reported", which is different from zero and must stay that way.
      let stepProviderCostUsd: number | undefined;
      let stepReasoningTokens: number | undefined;
      let finishReason: string | null = null;

      try {
        for await (const chunk of this.provider.stream(request, signal)) {
          if (ttft === null) ttft = this.now() - startedAt;
          switch (chunk.t) {
            case "text":
              streamed.text += chunk.text;
              emit({ t: "text.delta", text: chunk.text });
              break;
            case "tool.delta": {
              const slot = streamed.calls.get(chunk.index) ?? { args: "" };
              if (chunk.id !== undefined) slot.id = chunk.id;
              if (chunk.name !== undefined) slot.name = chunk.name;
              if (chunk.argsFragment !== undefined) slot.args += chunk.argsFragment;
              streamed.calls.set(chunk.index, slot);
              break;
            }
            case "usage":
              usage = {
                tokensIn: chunk.tokensIn,
                tokensOut: chunk.tokensOut,
                cacheRead: chunk.cacheRead,
                cacheWrite: chunk.cacheWrite,
              };
              stepProviderCostUsd = chunk.providerCostUsd;
              stepReasoningTokens = chunk.reasoningTokens;
              break;
            case "done":
              finishReason = chunk.finishReason;
              break;
            default:
              break;
          }
        }
      } catch (e) {
        const failure = abortOrHarnessError(e, signal);
        totals.ttftMs ??= ttft;
        await finish(failure.code === "aborted" ? "aborted" : "error", failure.code);
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }

      const stepCost = costMicroUsd(usage, this.provider.pricing);
      totals.ttftMs ??= ttft;

      const calls = [...streamed.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
      // Recorded on the step, not only in the event stream: "what did this step ask
      // for?" is the first question anyone asks of a journal after an incident.
      const stepToolCalls =
        calls.length === 0
          ? undefined
          : calls.map((call) => ({
              id: call.id ?? "",
              name: call.name ?? "",
              args: parseArgsLenient(call.args),
            }));

      if (calls.length === 0) {
        accumulate(totals, stepCost, usage, stepProviderCostUsd, stepReasoningTokens);
        totals.steps = Math.max(totals.steps, step + 1);
        await recordStep({
          runId,
          step,
          model: request.model,
          tokensIn: usage.tokensIn,
          tokensOut: usage.tokensOut,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          costMicroUsd: stepCost,
          ...(stepToolCalls === undefined ? {} : { toolCalls: stepToolCalls }),
          ...(stepProviderCostUsd === undefined ? {} : { providerCostMicroUsd: Math.round(stepProviderCostUsd * 1_000_000) }),
          ...(stepReasoningTokens === undefined ? {} : { reasoningTokens: stepReasoningTokens }),
          ttftMs: ttft,
          durationMs: this.now() - startedAt,
          finishReason,
          ...(streamed.text === "" ? {} : { text: streamed.text, textHash: sha256Hex(streamed.text) }),
        });
        await flush();

        if (input.contract !== undefined) {
          const verdict = checkContract(input.contract, streamed.text);
          if (verdict.ok) {
            await finish("ok", undefined, verdict.value);
            return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
          }
          if (contractRepairsLeft > 0) {
            // One more turn, in the same run: same journal, same budget, and the
            // issue paths are what make the repair cheap instead of a rewrite.
            contractRepairsLeft -= 1;
            messages.push({ role: "assistant", content: streamed.text });
            // The issues go into the tail as an artifact, not into the system block:
            // they change per request, and the prefix has to stay byte-identical.
            plan = buildCachePlan(
              this.context,
              {
                ...input,
                artifacts: [
                  ...(input.artifacts ?? []),
                  {
                    name: "contract_issues",
                    text: [
                      "That answer did not satisfy the contract. Return the whole object again, fixing exactly these paths:",
                      ...verdict.issues.map((issue) => `- ${issue.path}: ${issue.message}`),
                    ].join("\n"),
                  },
                ],
              },
              { maxUserBlockChars: limits.maxUserBlockChars },
            );
            step += 1;
            continue;
          }
          // Fail closed, naming the paths: a caller can repair its prompt, not guess.
          await finish("error", "contract_invalid", { issues: verdict.issues, text: streamed.text });
          return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
        }

        await finish("ok", undefined, streamed.text === "" ? null : streamed.text);
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }

      // ---- validate before anything runs --------------------------------
      const prepared = this.prepare(calls, runId, step);
      const invalid = prepared.filter((p) => p.issues.length > 0);
      if (invalid.length > 0) {
        for (const item of invalid) {
          emit({
            t: "tool.result",
            id: item.callId,
            ok: false,
            error: item.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
          });
        }
        accumulate(totals, stepCost, usage, stepProviderCostUsd, stepReasoningTokens);
        totals.steps = Math.max(totals.steps, step + 1);

        if (repairsLeft > 0) {
          repairsLeft -= 1;
          const detail = invalid
            .map((p) => `- ${p.name ?? "(unnamed)"}: ${p.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`)
            .join("\n");
          messages.push({
            role: "user",
            content: `Your tool call was rejected before it ran. Fix the arguments and call it again.\n${detail}`,
          });
          // A repair costs a provider call, so it costs a step and its tokens.
          await recordStep({
            runId,
            step,
            model: request.model,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
            costMicroUsd: stepCost,
            ...(stepToolCalls === undefined ? {} : { toolCalls: stepToolCalls }),
            ...(stepProviderCostUsd === undefined ? {} : { providerCostMicroUsd: Math.round(stepProviderCostUsd * 1_000_000) }),
            ...(stepReasoningTokens === undefined ? {} : { reasoningTokens: stepReasoningTokens }),
            ttftMs: ttft,
            durationMs: this.now() - startedAt,
            finishReason: "tool_args_invalid",
            text: streamed.text,
          });
          step += 1;
          await flush();
          continue;
        }

        await finish("error", "tool_args_invalid");
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }

      // ---- journal intent, execute, journal result -----------------------
      for (const item of prepared) {
        emit({ t: "tool.call", id: item.callId, name: item.name ?? "", args: item.args });
      }

      let fatal: HarnessError | null = null;
      const executed = await mapWithConcurrency(prepared, limits.maxConcurrentTools, async (item) => {
        if (fatal !== null) return null;
        const key = item.key;
        const already = resultsByKey.get(key);
        if (already !== undefined) {
          return { item, result: { ...already, callId: item.callId }, replayed: true };
        }

        const attempted = seenIntents.has(key);
        if (attempted) {
          const recovery = await this.recover(item, key, { runId, step }, limits, signal);
          if (recovery.kind === "fatal") {
            fatal = recovery.error;
            return null;
          }
          if (recovery.kind === "reconciled") {
            resultsByKey.set(key, recovery.result);
            return { item, result: recovery.result, replayed: false };
          }
        }

        await this.store.putIntent({
          runId,
          step,
          callId: item.callId,
          tool: item.name ?? "",
          args: item.args,
          argsHash: hashValue(item.args),
          idempotencyKey: key,
          createdAt: this.now(),
        });
        seenIntents.add(key);

        const binding = item.binding;
        if (binding === null) {
          // Unreachable for validated calls; kept so the type system agrees.
          throw new HarnessError("config_invalid", `missing binding for '${String(item.name)}'`);
        }

        const startedExecute = this.now();
        const outcome = await executeTool(binding, item.args, {
          runId,
          step,
          callId: item.callId,
          idempotencyKey: key,
          signal,
          log: () => undefined,
          attachments: effectiveAttachments,
          ...(input.user === undefined ? {} : { user: input.user }),
        }, limits.toolTimeoutMs);

        const record: ToolResultRecord = {
          runId,
          step,
          callId: item.callId,
          tool: binding.name,
          ok: outcome.ok,
          ...(outcome.ok ? { output: outcome.output } : { error: outcome.error.message }),
          idempotencyKey: key,
          durationMs: this.now() - startedExecute,
          createdAt: this.now(),
        };
        await this.store.putResult(record);
        resultsByKey.set(key, record);
        return { item, result: record, replayed: false };
      });

      if (fatal !== null) {
        const error: HarnessError = fatal;
        accumulate(totals, stepCost, usage, stepProviderCostUsd, stepReasoningTokens);
        totals.steps = Math.max(totals.steps, step + 1);
        await flush();
        await finish("error", error.code);
        return buildResult(runId, terminalStatus, terminalReason, terminalOutput, metrics(), events, stepRecords, artifacts);
      }

      for (const entry of executed) {
        if (entry === null) continue;
        const { item, result, replayed } = entry;
        const alreadyAnnounced = announced.delete(item.key);
        if (!alreadyAnnounced) emit({
          t: "tool.result",
          id: item.callId,
          ok: result.ok,
          ...(result.ok ? { output: result.output } : { error: result.error }),
          ...(replayed ? { replayed: true } : {}),
        });
        if (result.ok && item.name === LOAD_TOOL) {
          const schema = result.output as ToolSchema | undefined;
          if (schema !== undefined && typeof schema.name === "string") loaded.add(schema.name);
        }
        // One place decides what a media result costs and what it adds to the
        // run, so a fifth media tool cannot forget to account for itself.
        const provenance = result.ok && !replayed ? mediaProvenance(item.name, result.output) : null;
        if (provenance !== null) {
          totals.mediaCostMicro += provenance.costMicroUsd;
          if (provenance.artifact !== null) artifacts.push(provenance.artifact);
          emit({
            t: "media.generated",
            data: {
              id: provenance.id,
              modality: provenance.modality,
              mime: provenance.mime,
              provider: provenance.provider,
              model: provenance.model,
              costMicroUsd: provenance.costMicroUsd,
              tool: provenance.tool,
            },
          });
        }
        messages.push({
          role: "tool",
          content: result.ok ? stringify(result.output) : `error: ${result.error ?? "failed"}`,
          toolCallId: item.callId,
          toolName: item.name ?? "",
        });
      }
      messages.push({ role: "assistant", content: streamed.text });

      accumulate(totals, stepCost, usage, stepProviderCostUsd, stepReasoningTokens);
      totals.steps = Math.max(totals.steps, step + 1);
      // Written only now, after its tools ran: the step record is the marker
      // that the side effects for that step are accounted for.
      await recordStep({
        runId,
        step,
        model: request.model,
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
        costMicroUsd: stepCost,
        ...(stepToolCalls === undefined ? {} : { toolCalls: stepToolCalls }),
        ...(stepProviderCostUsd === undefined ? {} : { providerCostMicroUsd: Math.round(stepProviderCostUsd * 1_000_000) }),
        ...(stepReasoningTokens === undefined ? {} : { reasoningTokens: stepReasoningTokens }),
        ttftMs: ttft,
        durationMs: this.now() - startedAt,
        finishReason,
        ...(streamed.text === "" ? {} : { text: streamed.text, textHash: sha256Hex(streamed.text) }),
      });
      await flush();

      repairsLeft = 1;
      step += 1;
    }
  }

  async *stream(input: RunInput, opts: RunOptions = {}): AsyncIterable<Event> {
    const queue: Event[] = [];
    let done = false;
    let failure: unknown = null;
    let notify: (() => void) | null = null;

    const promise = this.run(input, {
      ...opts,
      onEvent: (event) => {
        queue.push(event);
        opts.onEvent?.(event);
        notify?.();
      },
    }).then(
      () => {
        done = true;
        notify?.();
      },
      (e: unknown) => {
        failure = e;
        done = true;
        notify?.();
      },
    );

    for (;;) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (done) break;
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      notify = null;
    }

    await promise;
    if (failure !== null) throw failure;
  }

  /**
   * O8: a cheaper loop, not a second agent. One provider call, no tools, a hard
   * return budget, text only — so the parent pays for one tail block instead of
   * dragging ten tool results through its own context.
   */
  async scout(task: string, opts: { maxTokens?: number; signal?: AbortSignal } = {}): Promise<string> {
    const maxTokens = opts.maxTokens ?? 512;
    const signal = opts.signal ?? new AbortController().signal;
    const model = this.model.scout ?? this.model.default;
    let text = "";

    for await (const chunk of this.provider.stream(
      {
        model,
        system: [
          {
            text: "You are a bounded research sub-agent. You have no tools. Answer in plain text and stop when you have answered.",
          },
        ],
        messages: [{ role: "user", content: task }],
        maxTokens,
        stream: true,
      },
      signal,
    )) {
      if (chunk.t === "text") text += chunk.text;
      if (chunk.t === "done") break;
    }

    // A hard return budget, in the same character estimator the rest of the
    // package uses, so a runaway scout cannot flood the parent's context.
    const cap = maxTokens * 4;
    return text.length <= cap ? text : `${text.slice(0, cap)}\n[scout truncated]`;
  }

  // -------------------------------------------------------------------------

  /**
   * One model binding, outside the model loop (`MODEL_BINDINGS.md` §5) — but not
   * outside the journal: one intent before the request, one result after it, at a
   * **negative step** so a resume never reads it as a model step (the reason
   * `video.describe` is at `-1`, MEDIA §12.9). The same `runId` and arguments
   * replay the artifact instead of paying twice.
   *
   * The binding comes from `mediaBindings` or from the request; everything about
   * the vendor lives there, so nothing in this file knows a model name.
   */
  /** Everything one binding call needs, from the harness's config and this request. */
  private mediaDeps(request: InvokeRequest): BindingDeps {
    return {
      fetch: this.mediaFetch ?? globalThis.fetch,
      ...(this.mediaBaseUrl === undefined ? {} : { baseUrl: this.mediaBaseUrl }),
      env: this.env ?? process.env,
      ...(this.urlFor === undefined ? {} : { getUrl: this.urlFor }),
      // `always` (the default) is what a caller wants when the bytes are the product;
      // `lazy` and `never` exist because a 5 s Kling clip is 7.3 MB and copying it into
      // a blob store the caller never reads is egress for nothing.
      download: this.download === "always",
      // The deadline matters more here than anywhere: `invoke` is what a media app
      // calls, and it used to inherit a ~50 s ceiling nobody could see or change.
      ...pollDeps(this.poll, request.poll),
    };
  }

  /**
   * The bytes behind an artifact id. With `download: "lazy"` they were never copied,
   * so this asks the journal where the vendor put them and fetches once, caching.
   */
  async blob(id: string): Promise<Uint8Array | undefined> {
    const stored = await this.blobs?.get(id);
    if (stored instanceof Uint8Array) return stored;

    const runs = await this.store.listRuns({ limit: 64 });
    for (const run of runs) {
      const record = await this.store.getRun(run.runId);
      for (const result of record?.results ?? []) {
        const output = result.output;
        if (!isInvokeOutput(output) || output.artifactId !== id) continue;
        if (output.url === undefined) return undefined;
        // Through the guarded fetch: a blob download is a vendor hop like any other, and a
        // bare `fetch` here surfaced a connect timeout as `fetch failed` with no cause.
        const target = { provider: "blob", model: hostOf(output.url) };
        const response = await fetchWithRetry("download", target, this.mediaDeps({}), output.url);
        if (!response.ok) {
          throw new HarnessError(
            "media_provider_error",
            `blob '${id}': the vendor url answered HTTP ${String(response.status)} — it may have expired`,
            { id, status: response.status, url: output.url },
          );
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        await this.blobs?.put?.(id, bytes);
        return bytes;
      }
    }
    return undefined;
  }

  /**
   * What a call will cost, before it exists. The same arithmetic the pre-flight check
   * uses, so a UI that says "this clip is $0.35" and a refusal that says "$0.35 is over
   * your $0.05 ceiling" cannot disagree.
   */
  estimate(capability: ModelCapability, request: InvokeRequest = {}): InvokeEstimate {
    const binding = request.binding ?? bindingFor(this.bindings, capability);
    if (binding === undefined) {
      throw new HarnessError("media_unsupported", `no binding for '${capability}' — pass \`mediaBindings\` to createHarness`, { capability });
    }
    const attachments = request.attachments ?? (request.attachment === undefined ? [] : [request.attachment]);
    const quantity = billedQuantity(binding.unit, {
      ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
      ...(attachments[0] === undefined ? {} : { attachment: attachments[0] }),
      ...(attachments.length > 1 ? { attachments } : {}),
      ...(request.params === undefined ? {} : { params: request.params }),
    });
    const costMicros = bindingCostMicros(binding.unit, binding.price_micros_per_unit, quantity);
    return {
      capability,
      provider: binding.provider,
      model: binding.model,
      unit: binding.unit,
      quantity,
      costMicros,
      costUsd: microToUsd(costMicros),
    };
  }

  async invoke(capability: ModelCapability, request: InvokeRequest = {}): Promise<InvokeResult> {
    const binding = request.binding ?? bindingFor(this.bindings, capability);
    if (binding === undefined) {
      const known = this.bindings.map((b) => b.capability);
      throw new HarnessError(
        "media_unsupported",
        `no binding for '${capability}': ${
          known.length === 0
            ? "pass `mediaBindings: [...]` to createHarness (docs/MODEL_BINDINGS.md §2)"
            : `this SDK has ${known.join(", ")}`
        }`,
        { capability },
      );
    }
    assertBinding(binding);
    if (binding.capability !== capability) {
      throw new HarnessError(
        "config_invalid",
        `the binding passed for '${capability}' is a '${binding.capability}' binding (${binding.provider}/${binding.model}); a capability and a binding must agree`,
        { capability, binding: binding.capability },
      );
    }

    const runId = request.runId ?? randomUUID();
    const attachments = request.attachments ?? (request.attachment === undefined ? [] : [request.attachment]);
    const attachment = attachments[0];
    const ctx: BindingCtx = {
      ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
      ...(attachment === undefined ? {} : { attachment }),
      ...(attachments.length > 1 ? { attachments } : {}),
      ...(request.params === undefined ? {} : { params: request.params }),
    };
    // The model is part of the identity: pointing the same request at a different
    // vendor is a different call, and must not replay the first one's answer.
    const args = {
      capability,
      provider: binding.provider,
      model: binding.model,
      prompt: request.prompt,
      // Single input keeps the old key, so a journal written before this release still
      // replays instead of paying again; the list appears only when it matters.
      attachment: attachment?.id,
      ...(attachments.length > 1 ? { attachments: attachments.map((a) => a.id) } : {}),
      params: request.params,
    };
    const key = idempotencyKey(runId, INVOKE_STEP, MODEL_INVOKE, args);
    const callId = `invoke_${key.slice(0, 8)}`;

    const prior = await this.store.getRun(runId);
    // A replay is checked before the intent is written, so a crash between the two
    // writes re-calls at most once and is never recorded twice.
    const recorded = prior?.results.find((result) => result.idempotencyKey === key && result.ok);
    if (recorded !== undefined && isInvokeOutput(recorded.output)) {
      // A job that was submitted and returned: this call is the continuation, and the
      // journal — not the caller's memory — holds where the vendor put it.
      const output = recorded.output;
      if (isPendingOutput(output)) {
        return await this.resumeInvoke(capability, binding, ctx, request, runId, key, callId, output);
      }
      return { ...toInvokeResult(recorded.output, runId), replayed: true };
    }

    // Money before side effects: an estimate from `unit × quantity` is exact for media,
    // so there is no reason to discover an over-budget call after the vendor charged.
    const estimate = this.estimate(capability, request);
    const ceiling = request.budget?.maxCostUsd ?? this.budget?.maxCostUsd;
    if (ceiling !== undefined) {
      const ceilingMicros = Math.round(Math.max(0, ceiling) * 1_000_000);
      if (estimate.costMicros > ceilingMicros) {
        throw new HarnessError(
          "budget_exceeded",
          `budget_exceeded: this '${capability}' call is estimated at $${estimate.costUsd.toFixed(4)} ` +
            `(${String(estimate.quantity)} × ${String(estimate.unit)} at ${String(binding.price_micros_per_unit)} µ$/unit), ` +
            `over the $${Math.max(0, ceiling).toFixed(4)} ceiling. Nothing was sent.`,
          {
            capability,
            estimateMicros: estimate.costMicros,
            ceilingMicros,
            unit: estimate.unit,
            quantity: estimate.quantity,
          },
        );
      }
    }

    if (prior === null) {
      await this.store.createRun({
        runId,
        appId: this.appId,
        shape: "media",
        trigger: "user",
        inputHash: hashValue(args),
        appPrefixHash: this.prefix.hash,
        userBlockHash: null,
        prefixTokensEst: this.prefix.tokensEst,
        model: binding.model,
        startedAt: this.now(),
        configHash: this.context.configHash,
      });
      await this.store.appendEvents(
        runId,
        [{ t: "run.start", runId, shape: "media", trigger: "user", appPrefixHash: this.prefix.hash, userBlockHash: null }],
        this.now(),
      );
    }

    await this.store.putIntent({
      runId,
      step: INVOKE_STEP,
      callId,
      tool: MODEL_INVOKE,
      args,
      argsHash: hashValue(args),
      idempotencyKey: key,
      createdAt: this.now(),
    });

    const deps = this.mediaDeps(request);
    const startedAt = this.now();

    // ---- submit and return -------------------------------------------------
    // A media job is minutes; an HTTP request is not. Submit, journal where the job
    // lives, return. `invoke` with the same runId later continues it.
    if (request.wait === false) {
      if (binding.transport !== "queue") {
        throw new HarnessError(
          "config_invalid",
          `binding ${binding.provider}/${binding.model} is a 'sync' transport: its answer IS the response, so there is nothing to return early. submit-and-return needs 'queue' (it is what status_url is for).`,
          { capability, transport: binding.transport },
        );
      }
      let job: SubmittedJob;
      try {
        job = await submitInvoke(await prepareInvoke(binding, ctx, deps), deps);
      } catch (e) {
        await this.failInvoke(runId, key, callId, startedAt, e);
        throw isHarnessError(e)
        ? e
        : new HarnessError(
            "media_provider_error",
            `${binding.provider}/${binding.model}: ${(e as Error).message} — see the cause; an unclassified error in this path used to lose it`,
            { provider: binding.provider, model: binding.model },
            { cause: e },
          );
      }

      const pending: PendingInvokeOutput = {
        pending: true,
        job,
        capability,
        provider: binding.provider,
        model: binding.model,
        unit: binding.unit,
        quantity: estimate.quantity,
        costMicros: estimate.costMicros,
        estimateMicros: estimate.costMicros,
        submittedAt: this.now(),
      };
      // The run stays open on purpose: it is a job, not a result.
      await this.store.putResult({
        runId,
        step: INVOKE_STEP,
        callId,
        tool: MODEL_INVOKE,
        ok: true,
        output: pending,
        idempotencyKey: key,
        durationMs: this.now() - startedAt,
        createdAt: this.now(),
      });
      return {
        runId,
        status: "pending",
        capability,
        provider: binding.provider,
        model: binding.model,
        unit: binding.unit,
        quantity: estimate.quantity,
        costMicros: estimate.costMicros,
        estimateMicros: estimate.costMicros,
        job,
        replayed: false,
      };
    }

    // ---- one call ----------------------------------------------------------
    let response: Record<string, unknown>;
    let prepared: PreparedInvoke;
    let outcome: BindingOutcome;
    try {
      prepared = await prepareInvoke(binding, ctx, deps);
      response =
        binding.transport === "queue"
          ? await awaitJob(binding, await submitInvoke(prepared, deps), deps)
          : await (async (): Promise<Record<string, unknown>> => {
              // A sync binding answers in the POST itself; `prepareInvoke` did the work
              // that has to happen before it.
              return await this.syncCall(prepared, deps);
            })();
      outcome = await outcomeFromResponse(prepared, response, deps);
    } catch (e) {
      await this.failInvoke(runId, key, callId, startedAt, e);
      throw isHarnessError(e)
        ? e
        : new HarnessError(
            "media_provider_error",
            `${binding.provider}/${binding.model}: ${(e as Error).message} — see the cause; an unclassified error in this path used to lose it`,
            { provider: binding.provider, model: binding.model },
            { cause: e },
          );
    }

    return await this.recordOutcome({
      runId,
      key,
      callId,
      capability,
      attachment,
      outcome,
      estimateMicros: estimate.costMicros,
      startedAt,
      replayed: false,
    });
  }

  /**
   * What a run is doing: `pending` means a job was submitted and nothing is waiting on
   * it. This is the question after a crash, and the only way a serverless caller can
   * find the jobs its dead process submitted.
   */
  async runStatus(runId: string): Promise<RunStatusView> {
    const record = await this.store.getRun(runId);
    if (record === null) return { runId, status: "missing" };

    const pending = record.results.find((result) => result.ok && isInvokeOutput(result.output) && isPendingOutput(result.output));
    if (pending !== undefined && record.status !== "ok" && record.status !== "error") {
      const output = pending.output as PendingInvokeOutput;
      const submittedAt = output.submittedAt ?? pending.createdAt;
      return {
        runId,
        status: "pending",
        capability: output.capability,
        model: output.model,
        job: output.job,
        submittedAt,
        ageMs: this.now() - submittedAt,
      };
    }

    const finished = record.results.find((result) => result.ok && isInvokeOutput(result.output));
    if (finished !== undefined && isInvokeOutput(finished.output) && record.status === "ok") {
      return { runId, status: "ok", result: { ...toInvokeResult(finished.output, runId), replayed: false } };
    }

    return {
      runId,
      status: record.status === "error" ? "error" : record.status === "ok" ? "ok" : "running",
      ...(record.reason === undefined ? {} : { reason: record.reason }),
    };
  }

  /** Every submitted job nothing has finished. The first question after a crash. */
  async pending(opts: { limit?: number } = {}): Promise<RunStatusView[]> {
    const runs = await this.store.listRuns({ limit: opts.limit ?? 50 });
    const out: RunStatusView[] = [];
    for (const run of runs) {
      const view = await this.runStatus(run.runId);
      if (view.status === "pending") out.push(view);
    }
    return out;
  }

  /**
   * N media steps in one run. A gallery is "one prompt, four images", and four
   * independent `invoke` calls means four runs, four ceilings and no single row that
   * answers "what did this gallery cost".
   *
   * Each item is its own journaled step (a negative step number, like `invoke`), so a
   * retry replays the ones that finished and pays only for the rest. The concurrency cap
   * defaults to 2: media jobs are slow, and eight parallel submits to one queue finish
   * later than two.
   */
  async invokeAll(capability: ModelCapability, request: InvokeAllRequest = {}): Promise<InvokeAllResult> {
    const count = Math.max(1, Math.floor(request.count ?? 1));
    const concurrency = Math.max(1, Math.min(count, Math.floor(request.concurrency ?? 2)));
    const binding = request.binding ?? bindingFor(this.bindings, capability);
    if (binding === undefined) {
      throw new HarnessError("media_unsupported", `no binding for '${capability}': pass \`mediaBindings\` to createHarness`, { capability });
    }
    assertBinding(binding);
    const runId = request.runId ?? randomUUID();
    const attachments = request.attachments ?? (request.attachment === undefined ? [] : [request.attachment]);
    const ctx: BindingCtx = {
      ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
      ...(attachments[0] === undefined ? {} : { attachment: attachments[0] }),
      ...(attachments.length > 1 ? { attachments } : {}),
      ...(request.params === undefined ? {} : { params: request.params }),
    };
    const perItem = this.estimate(capability, request);

    // One ceiling for the whole gallery, checked once. `count` images are `count`
    // times the estimate, and the caller can see that number before anything runs.
    const ceiling = request.budget?.maxCostUsd ?? this.budget?.maxCostUsd;
    const totalEstimateMicros = perItem.costMicros * count;
    if (ceiling !== undefined) {
      const ceilingMicros = Math.round(Math.max(0, ceiling) * 1_000_000);
      if (totalEstimateMicros > ceilingMicros) {
        throw new HarnessError(
          "budget_exceeded",
          `budget_exceeded: ${String(count)} × '${capability}' is estimated at $${microToUsd(totalEstimateMicros).toFixed(4)}, ` +
            `over the $${Math.max(0, ceiling).toFixed(4)} ceiling. Nothing was sent.`,
          { capability, count, estimateMicros: totalEstimateMicros, ceilingMicros },
        );
      }
    }

    const prior = await this.store.getRun(runId);
    if (prior === null) {
      await this.store.createRun({
        runId,
        appId: this.appId,
        shape: "media",
        trigger: "user",
        inputHash: hashValue({ capability, prompt: request.prompt, attachments: attachments.map((a: Attachment) => a.id), count }),
        appPrefixHash: this.prefix.hash,
        userBlockHash: null,
        prefixTokensEst: this.prefix.tokensEst,
        model: binding.model,
        startedAt: this.now(),
        configHash: this.context.configHash,
      });
      await this.store.appendEvents(
        runId,
        [{ t: "run.start", runId, shape: "media", trigger: "user", appPrefixHash: this.prefix.hash, userBlockHash: null }],
        this.now(),
      );
    }

    const deps = this.mediaDeps(request);
    const indexes = Array.from({ length: count }, (_, index) => index);

    const items = await mapWithConcurrency(indexes, concurrency, async (index): Promise<InvokeAllItem> => {
      const baseArgs = {
        capability,
        provider: binding.provider,
        model: binding.model,
        prompt: request.prompt,
        attachment: attachments[0]?.id,
        ...(attachments.length > 1 ? { attachments: attachments.map((a: Attachment) => a.id) } : {}),
        params: request.params,
        ...(count > 1 ? { index } : {}),
      };
      const step = INVOKE_STEP - index;
      const key = idempotencyKey(runId, step, MODEL_INVOKE, baseArgs);
      const callId = `invoke_${key.slice(0, 8)}`;
      const startedAt = this.now();

      const recorded = prior?.results.find((result) => result.idempotencyKey === key && result.ok);
      if (recorded !== undefined && isInvokeOutput(recorded.output)) {
        if (isPendingOutput(recorded.output)) {
          try {
            const prepared = await prepareInvoke(binding, ctx, deps);
            const response = await awaitJob(binding, recorded.output.job, deps);
            const outcome = await outcomeFromResponse(prepared, response, deps);
            const value = await this.recordItem({
              runId, key, callId, capability, attachment: ctx.attachment, outcome,
              estimateMicros: recorded.output.estimateMicros ?? recorded.output.costMicros, startedAt, replayed: false,
            });
            return { ok: true, index, value: value.result };
          } catch (e) {
            const failure = isHarnessError(e) ? e : new HarnessError("media_provider_error", (e as Error).message);
            return { ok: false, index, error: { code: failure.code, message: failure.message } };
          }
        }
        return { ok: true, index, value: { ...toInvokeResult(recorded.output, runId), replayed: true } };
      }

      await this.store.putIntent({
        runId, step, callId, tool: MODEL_INVOKE, args: baseArgs,
        argsHash: hashValue(baseArgs), idempotencyKey: key, createdAt: this.now(),
      });

      try {
        const prepared = await prepareInvoke(binding, ctx, deps);
        const response =
          binding.transport === "queue"
            ? await awaitJob(binding, await submitInvoke(prepared, deps), deps)
            : await this.syncCall(prepared, deps);
        const outcome = await outcomeFromResponse(prepared, response, deps);
        const value = await this.recordItem({
          runId, key, callId, capability, attachment: ctx.attachment, outcome,
          estimateMicros: perItem.costMicros, startedAt, replayed: false,
        });
        return { ok: true, index, value: value.result };
      } catch (e) {
        const failure = isHarnessError(e) ? e : new HarnessError("media_provider_error", (e as Error).message);
        // The failure is journaled against its own step, so a retry does not repeat it
        // silently and does repeat the work.
        await this.store.putResult({
          runId, step, callId, tool: MODEL_INVOKE, ok: false, error: failure.code,
          idempotencyKey: key, durationMs: this.now() - startedAt, createdAt: this.now(),
        });
        return { ok: false, index, error: { code: failure.code, message: failure.message } };
      }
    });

    const succeeded = items.filter((item) => item.ok);
    const failed = items.length - succeeded.length;
    const totalCostMicros = succeeded.reduce((sum, item) => sum + (item.ok ? item.value.costMicros : 0), 0);
    const summary: InvokeAllResult = {
      runId,
      items,
      succeeded: succeeded.length,
      failed,
      totalCostMicros,
      replayed: items.every((item) => item.ok && item.value.replayed === true),
    };

    // Partial failure is a run-level outcome: the journal says which items landed, and
    // the run says the batch did not. Guessing a "partial" status would hide it from
    // every caller that checks for "error".
    const firstError = items.find((item) => !item.ok);
    const status = failed === 0 ? "ok" : "error";
    const reason = failed === 0 ? undefined : failed === items.length ? (firstError?.ok === false ? firstError.error.code : "media_provider_error") : "media_partial";
    await this.store.appendEvents(
      runId,
      [{ t: "run.end", status, ...(reason === undefined ? {} : { reason }), output: summary }],
      this.now(),
    );
    await this.store.finishRun(runId, {
      status,
      ...(reason === undefined ? {} : { reason }),
      output: summary,
      endedAt: this.now(),
    });
    return summary;
  }

  /**
   * What the journal says was spent. A media app's quotas are unit-shaped — "20 images
   * and 40 seconds per user per day" — and the rows to answer that are already written;
   * this is the read.
   */
  async usage(opts: { since?: number; userId?: string; limit?: number } = {}): Promise<UsageSummary> {
    const runs = await this.store.listRuns({ limit: opts.limit ?? 200 });
    const units: Record<string, number> = Object.fromEntries(BILLING_UNITS.map((unit) => [unit, 0]));
    const tokens = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
    let mediaCostMicros = 0;
    let llmCostMicros = 0;
    let counted = 0;

    for (const run of runs) {
      if (opts.userId !== undefined && run.userId !== opts.userId) continue;
      if (opts.since !== undefined && run.startedAt < opts.since) continue;
      const record = await this.store.getRun(run.runId);
      if (record === null) continue;
      counted += 1;
      for (const result of record.results) {
        if (!result.ok || !isInvokeOutput(result.output) || isPendingOutput(result.output)) continue;
        units[result.output.unit] = (units[result.output.unit] ?? 0) + result.output.quantity;
        mediaCostMicros += result.output.costMicros;
      }
      for (const step of record.steps) {
        llmCostMicros += step.costMicroUsd;
        tokens.in += step.tokensIn;
        tokens.out += step.tokensOut;
        tokens.cacheRead += step.cacheReadTokens;
        tokens.cacheWrite += step.cacheWriteTokens;
      }
    }

    return {
      runs: counted,
      ...(opts.since === undefined ? {} : { since: opts.since }),
      ...(opts.userId === undefined ? {} : { userId: opts.userId }),
      units,
      mediaCostMicros,
      llmCostMicros,
      costMicros: mediaCostMicros + llmCostMicros,
      tokens,
    };
  }

  /** A sync binding: one POST, the answer in the response. */
  private async syncCall(prepared: PreparedInvoke, deps: BindingDeps): Promise<Record<string, unknown>> {
    const response = await deps.fetch(prepared.endpoint, {
      method: "POST",
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
    });
    if (!response.ok) {
      throw new HarnessError(
        "media_provider_error",
        `${prepared.binding.provider}: '${prepared.binding.model}' — HTTP ${String(response.status)}`,
        { provider: prepared.binding.provider, model: prepared.binding.model, status: response.status, hop: "call" },
      );
    }
    return (await response.json()) as Record<string, unknown>;
  }

  /** The failure that leaves the intent in place: a retry is a resume, not a charge. */
  private async failInvoke(runId: string, key: string, callId: string, startedAt: number, e: unknown): Promise<void> {
    const failure = isHarnessError(e) ? e : new HarnessError("media_provider_error", (e as Error).message);
    await this.store.putResult({
      runId,
      step: INVOKE_STEP,
      callId,
      tool: MODEL_INVOKE,
      ok: false,
      error: failure.code,
      idempotencyKey: key,
      durationMs: this.now() - startedAt,
      createdAt: this.now(),
    });
    await this.store.finishRun(runId, { status: "error", reason: failure.code, endedAt: this.now() });
  }

  /**
   * Continue a submitted job. The handles came out of the journal, so this works in a
   * process that never saw the submit — which is the point of submit-and-return.
   */
  private async resumeInvoke(
    capability: ModelCapability,
    binding: ModelBinding,
    ctx: BindingCtx,
    request: InvokeRequest,
    runId: string,
    key: string,
    callId: string,
    pending: PendingInvokeOutput,
  ): Promise<InvokeResult> {
    const deps = this.mediaDeps(request);
    const startedAt = this.now();
    let outcome: BindingOutcome;
    try {
      const prepared = await prepareInvoke(binding, ctx, deps);
      const response = await awaitJob(binding, pending.job, deps);
      outcome = await outcomeFromResponse(prepared, response, deps);
    } catch (e) {
      await this.failInvoke(runId, key, callId, startedAt, e);
      throw isHarnessError(e)
        ? e
        : new HarnessError(
            "media_provider_error",
            `${binding.provider}/${binding.model}: ${(e as Error).message} — see the cause; an unclassified error in this path used to lose it`,
            { provider: binding.provider, model: binding.model },
            { cause: e },
          );
    }
    return await this.recordOutcome({
      runId,
      key,
      callId,
      capability,
      attachment: ctx.attachment,
      outcome,
      estimateMicros: pending.estimateMicros ?? pending.costMicros,
      startedAt,
      replayed: false,
    });
  }

  /** One place turns an outcome into journal rows, events and a result. */
  private async recordOutcome(p: RecordOutcome): Promise<InvokeResult> {
    const value = await this.recordItem(p);
    const output = value.output as InvokeOutputRecord;
    await this.store.appendEvents(p.runId, [{ t: "run.end", status: "ok", output }], this.now());
    await this.store.finishRun(p.runId, { status: "ok", output, endedAt: this.now() });
    return value.result;
  }

  /**
   * The item half: result row plus the money event, and never the run's ending. A
   * gallery has several items and one ending.
   */
  private async recordItem(p: RecordOutcome): Promise<{ result: InvokeResult; output: InvokeOutputRecord }> {
    const { runId, key, callId, capability, attachment, outcome, estimateMicros } = p;

    // Bytes never enter the journal: the artifact id does, and the bytes go where
    // every other artifact goes. `never` returns no id at all, so nothing pretends the
    // library kept something it did not.
    const hasResult = outcome.url !== undefined || outcome.bytes !== undefined;
    const artifactId = hasResult && this.download !== "never" ? artifactIdFor(key) : undefined;
    if (artifactId !== undefined && outcome.bytes !== undefined) {
      await this.blobs?.put?.(artifactId, outcome.bytes);
    }
    const output: InvokeOutputRecord = {
      capability,
      provider: outcome.provider,
      model: outcome.model,
      unit: outcome.unit,
      quantity: outcome.quantity,
      costMicros: outcome.costMicros,
      estimateMicros,
      ...(outcome.providerCostUsd === undefined ? {} : { providerCostUsd: outcome.providerCostUsd }),
      ...(outcome.text === undefined ? {} : { text: outcome.text }),
      ...(artifactId === undefined ? {} : { artifactId }),
      ...(outcome.mime === undefined ? {} : { mime: outcome.mime }),
      ...(outcome.url === undefined ? {} : { url: outcome.url }),
    };

    await this.store.putResult({
      runId,
      step: INVOKE_STEP,
      callId,
      tool: MODEL_INVOKE,
      ok: true,
      output,
      idempotencyKey: key,
      durationMs: this.now() - p.startedAt,
      createdAt: this.now(),
    });

    // One event for the money, on a fresh call only — a replay is not a charge.
    const mediaId = artifactId ?? attachment?.id;
    const events: Event[] = [];
    if (mediaId !== undefined) {
      events.push({
        t: "media.generated",
        data: {
          id: mediaId,
          modality: capabilityModality(capability, attachment),
          mime: output.mime ?? attachment?.mime ?? "",
          provider: outcome.provider,
          model: outcome.model,
          costMicroUsd: outcome.costMicros,
          tool: MODEL_INVOKE,
        },
      });
    }
    await this.store.appendEvents(runId, events, this.now());
    return { result: { ...toInvokeResult(output, runId), replayed: p.replayed }, output };
  }
  // -------------------------------------------------------------------------

  /**
   * Video in, in the order docs/MEDIA.md §5 fixes (and it is a test, not a
   * comment):
   *
   *   1. `frameExtractor` — the caller's hook, into image attachments.
   *   2. `mediaProvider.understandVideo` — one journaled call, returning text.
   *   3. fail closed: `media_unsupported`, naming both routes.
   *
   * A text provider that *declares* video (the mock, which sees name + metadata)
   * needs no conversion at all, so it is kept as-is rather than paying for a
   * description of something it can already read. Nothing is transcoded here, and
   * the video reference stays in the tail whichever route runs.
   */
  private async resolveAttachments(
    attachments: Attachment[],
  ): Promise<{ attachments: Attachment[]; describe: Attachment[] }> {
    if (attachments.length === 0) return { attachments: [], describe: [] };

    const out: Attachment[] = [];
    const describe: Attachment[] = [];
    for (const attachment of attachments) {
      if (attachment.modality !== "video" || this.provider.media?.["video"] === true) {
        out.push(attachment);
        continue;
      }
      // Route 1: the hook. Cheapest, keeps the provider in the text path, and the
      // caller's pipeline owns decoding — so it wins whenever it is configured.
      if (this.frameExtractor !== undefined) {
        const frames = await this.frameExtractor(attachment);
        if (frames.length === 0) {
          throw new HarnessError(
            "media_invalid",
            `frameExtractor returned no frames for video '${attachment.id}'; a clip with no frames cannot be sent to ${this.provider.name}`,
            { id: attachment.id },
          );
        }
        // Frames are a provider-native expansion of the clip, so the per-run count
        // limit does not apply to them; their mime types and sizes still must be.
        validateAttachments(frames, { ...this.mediaLimits, maxAttachments: frames.length });
        for (const frame of frames) {
          if (frame.modality !== "image") {
            throw new HarnessError(
              "media_invalid",
              `frameExtractor produced a ${frame.modality} attachment ('${frame.id}'); frames must be images`,
              { id: frame.id, modality: frame.modality },
            );
          }
          out.push(frame);
        }
        continue;
      }
      // Route 2: the media provider describes it. Collected here, called after
      // `run.start` so the call and its cost are inside the run.
      if (this.media?.capabilities.videoUnderstanding === true) {
        describe.push(attachment);
        continue;
      }
      // Route 3: fail closed, before the run exists, naming both ways out.
      throw new HarnessError(
        "media_unsupported",
        `video input '${attachment.id}' cannot be resolved: ${this.provider.name} does not accept video, no \`frameExtractor\` is configured (no ffmpeg is bundled and nothing here will transcode), and ${
          this.media === undefined
            ? "no media provider is configured, so nothing can describe the clip"
            : `the media provider '${this.media.name}' declares videoUnderstanding: false`
        }. Pass \`frameExtractor: (attachment) => Promise<Attachment[]>\` to turn the clip into images, or configure a media provider with \`capabilities.videoUnderstanding\` (falMediaProvider, model fal-ai/video-understanding: $0.01 per 5 s) so one journaled call returns a description.`,
        { provider: this.provider.name, modality: "video", id: attachment.id },
      );
    }
    return { attachments: out, describe };
  }

  /**
   * One journaled `video.describe` per clip, replayed from the journal on resume.
   *
   * The record is an intent, then the provider call, then a result — the same
   * ordering every other side effect gets — and the result is shaped like a media
   * tool result (`media` + `provider` + `model` + `costMicroUsd`) so the existing
   * provenance path counts its cost and emits its `media.generated` event, on a
   * fresh run and on a resume, from one place.
   */
  private async describeVideos(
    videos: Attachment[],
    at: {
      runId: string;
      prior: RunRecord | null;
      totals: { mediaCostMicro: number };
      emit: (event: Event) => void;
    },
  ): Promise<Record<string, string>> {
    const media = this.media;
    if (media === undefined) {
      throw new HarnessError("config_invalid", "video.describe was selected without a media provider");
    }

    const notes: Record<string, string> = {};
    for (const attachment of videos) {
      const args = { attachment: attachment.id };
      const key = idempotencyKey(at.runId, VIDEO_DESCRIBE_STEP, VIDEO_DESCRIBE, args);
      const callId = `describe_${key.slice(0, 8)}`;

      // A resumed run replays the description it already paid for. Checked before
      // the intent is written, so a crash between the two writes re-calls at most
      // once and is never recorded twice.
      const recorded = at.prior?.results.find((r) => r.idempotencyKey === key && r.ok);
      const replayed = recorded === undefined ? undefined : descriptionOf(recorded.output);
      if (replayed !== undefined) {
        notes[attachment.id] = replayed;
        continue;
      }

      await this.store.putIntent({
        runId: at.runId,
        step: VIDEO_DESCRIBE_STEP,
        callId,
        tool: VIDEO_DESCRIBE,
        args,
        argsHash: hashValue(args),
        idempotencyKey: key,
        createdAt: this.now(),
      });

      const startedAt = this.now();
      const understanding = await media.understandVideo({ attachment, prompt: VIDEO_DESCRIBE_PROMPT });
      // §8 bills per second of video; a provider that cannot report one falls back
      // to the attachment's own metadata, then to 5 s — never to "free".
      const durationMs =
        understanding.durationMs > 0 ? understanding.durationMs : (attachment.duration_ms ?? DEFAULT_VIDEO_MS);
      const text = clampDescription(normalizeText(understanding.text));
      if (text === "") {
        throw new HarnessError(
          "media_provider_error",
          `${media.name} returned an empty description for video '${attachment.id}'; an empty note would look like a clip nobody understood`,
          { provider: media.name, id: attachment.id },
        );
      }
      const output = {
        route: "media-provider",
        text,
        durationMs,
        provider: media.name,
        model: "video-understanding",
        costMicroUsd: videoUnderstandingCostMicroUsd(durationMs, this.mediaPricing),
        media: { id: attachment.id, modality: "video", mime: attachment.mime },
      };

      await this.store.putResult({
        runId: at.runId,
        step: VIDEO_DESCRIBE_STEP,
        callId,
        tool: VIDEO_DESCRIBE,
        ok: true,
        output,
        idempotencyKey: key,
        durationMs: this.now() - startedAt,
        createdAt: this.now(),
      });

      const provenance = mediaProvenance(VIDEO_DESCRIBE, output);
      if (provenance !== null) {
        at.totals.mediaCostMicro += provenance.costMicroUsd;
        at.emit({
          t: "media.generated",
          data: {
            id: provenance.id,
            modality: provenance.modality,
            mime: provenance.mime,
            provider: provenance.provider,
            model: provenance.model,
            costMicroUsd: provenance.costMicroUsd,
            tool: provenance.tool,
          },
        });
      }
      notes[attachment.id] = text;
    }
    return notes;
  }

  private async buildRequest(
    plan: CachePlan,
    input: RunInput,
    messages: ChatMessage[],
    loaded: Set<string>,
    attachments: Attachment[],
  ): Promise<ChatRequest> {
    const tools: ToolSchema[] = [...plan.appPrefix.tools];
    const seen = new Set(tools.map((t) => t.name));
    if (this.runtime.loader !== null) {
      tools.push({
        name: LOAD_TOOL,
        description: this.runtime.loader.description,
        schema: this.runtime.loader.schema,
      });
      seen.add(LOAD_TOOL);
    }
    for (const name of loaded) {
      const decl = this.runtime.decls.get(name);
      if (decl !== undefined && !seen.has(name)) {
        tools.push(decl);
        seen.add(name);
      }
    }

    // The tail always describes every attachment, including a clip that was
    // turned into frames. Only the parts reference what the provider can take.
    const content: string | ContentPart[] =
      attachments.length === 0
        ? plan.tail
        : [
            { type: "text", text: plan.tail },
            ...attachments.map((attachment): ContentPart => ({ type: "attachment", ref: attachment.id })),
          ];

    // A contract is a request for structure, so ask the provider to constrain
    // generation when it can — and only then. Providers that cannot are declared
    // (`Provider.responseFormat`) and simply skip this; the loop's own validation is
    // what makes the guarantee provider-independent.
    const contractFormat =
      input.contract !== undefined &&
      input.contract.responseFormat !== false &&
      this.provider.responseFormat?.jsonSchema === true
        ? ({
            type: "json_schema",
            json_schema: {
              name: input.contract.name ?? "output",
              schema: input.contract.schema,
              strict: true,
            },
          } as const)
        : undefined;
    const responseFormat = input.responseFormat ?? contractFormat;

    return {
      model: input.model ?? this.model.default,
      system: plan.segments,
      messages: [...messages, { role: "user", content }],
      ...(tools.length === 0 ? {} : { tools }),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(this.blobs === undefined ? {} : { blobs: this.blobs }),
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
      ...(responseFormat === undefined ? {} : { responseFormat }),
      stream: true,
    };
  }

  /** Wrap the caller's uploader: existing url first, bytes second, memoised by id. */
  private makeUrlFor(upload: Uploader): (attachment: Attachment) => Promise<string | undefined> {
    const cache = new Map<string, string>();
    return async (attachment: Attachment): Promise<string | undefined> => {
      if (attachment.url !== undefined && attachment.url !== "") return attachment.url;
      const cached = cache.get(attachment.id);
      if (cached !== undefined) return cached;
      // Bytes from the blob store, or — for an artifact id from an earlier call whose
      // `download` was `lazy` — fetched once through the journal. This is what makes
      // image → video → image a chain of attachments rather than of hand-passed urls.
      const stored = await this.blobs?.get(attachment.id);
      const bytes = stored instanceof Uint8Array ? stored : await this.blob(attachment.id);
      const url = await upload(attachment, bytes instanceof Uint8Array ? bytes : undefined);
      if (url !== undefined && url !== "") cache.set(attachment.id, url);
      return url;
    };
  }

  private prepare(
    calls: Array<{ id?: string; name?: string; args: string }>,
    runId: string,
    step: number,
  ): Array<{
    callId: string;
    name: string | undefined;
    args: unknown;
    key: string;
    binding: ToolBinding | null;
    issues: ValidationIssue[];
  }> {
    const out: Array<{
      callId: string;
      name: string | undefined;
      args: unknown;
      key: string;
      binding: ToolBinding | null;
      issues: ValidationIssue[];
    }> = [];

    calls.forEach((call, index) => {
      const callId = call.id ?? `call_${String(index)}`;
      let args: unknown = {};
      let issues: ValidationIssue[] = [];

      try {
        args = call.args.trim() === "" ? {} : (JSON.parse(call.args) as unknown);
      } catch (e) {
        issues = [{ path: "$", message: `arguments are not valid JSON (${(e as Error).message})` }];
      }

      let binding = this.runtime.bindings.get(call.name ?? "") ?? null;
      if (call.name === LOAD_TOOL && this.runtime.loader !== null) {
        binding = {
          name: LOAD_TOOL,
          tool: this.runtime.loader,
          decl: {
            name: LOAD_TOOL,
            description: this.runtime.loader.description,
            schema: this.runtime.loader.schema,
          },
          mode: "idempotent",
        };
      }

      if (binding === null && issues.length === 0) {
        const available = [...this.runtime.bindings.keys()].join(", ");
        issues = [{ path: "$", message: `unknown tool '${String(call.name)}'. Available: ${available}` }];
      }
      if (binding !== null && issues.length === 0) {
        issues = validateAgainstSchema(binding.decl.schema, args);
        if (issues.length > 0) {
          issues = [{ path: "$", message: formatIssues(issues) }];
        }
      }

      out.push({
        callId,
        name: call.name,
        args,
        key: idempotencyKey(runId, step, binding?.name ?? String(call.name), args),
        binding,
        issues,
      });
    });

    return out;
  }

  /**
   * What to do when the journal holds an intent for this call but no result:
   * the process died between the two writes, so the effect may or may not have
   * landed. The three modes are the whole answer, and guessing is not one of them.
   */
  private async recover(
    item: { callId: string; name: string | undefined; binding: ToolBinding | null },
    key: string,
    at: { runId: string; step: number },
    limits: HarnessLimits,
    signal: AbortSignal,
  ): Promise<{ kind: "execute" } | { kind: "reconciled"; result: ToolResultRecord } | { kind: "fatal"; error: HarnessError }> {
    const binding = item.binding;
    if (binding === null) {
      return { kind: "fatal", error: new HarnessError("tool_indeterminate", `missing binding for '${String(item.name)}'`) };
    }
    if (binding.mode === "idempotent") return { kind: "execute" };
    if (binding.mode === "unreconcilable") {
      return {
        kind: "fatal",
        error: new HarnessError(
          "tool_indeterminate",
          `tool '${binding.name}' may have run before the crash and cannot be checked. Refusing to re-execute.`,
          { tool: binding.name, idempotencyKey: key },
        ),
      };
    }

    const reconcile = binding.tool.reconcile;
    if (reconcile === undefined) {
      return {
        kind: "fatal",
        error: new HarnessError("config_invalid", `tool '${binding.name}' is reconcilable but has no reconcile()`),
      };
    }
    const found = await reconcile.call(binding.tool, key);
    void limits;
    void signal;
    if (found === undefined) return { kind: "execute" };

    return {
      kind: "reconciled",
      result: {
        runId: at.runId,
        step: at.step,
        callId: item.callId,
        tool: binding.name,
        ok: true,
        output: found,
        idempotencyKey: key,
        durationMs: 0,
        createdAt: this.now(),
        reconciled: true,
      },
    };
  }
}

function normalizeContext(ctx: AppContext, tools: HarnessOptions["tools"]): AppContext {
  if (ctx.source !== "programmatic") return ctx;
  if (ctx.toolDecls.length > 0) return ctx;
  const list = tools ?? [];
  if (list.length === 0) return ctx;

  // A programmatic context derives its declarations from the handlers, so here — and
  // only here — a handler must carry the description and schema the model will see.
  const missing = list.filter((t) => t.description === undefined || t.schema === undefined);
  if (missing.length > 0) {
    throw new HarnessError(
      "config_invalid",
      `handler(s) ${missing.map((t) => t.name).join(", ")} have no \`description\`/\`schema\` and no tools/<name>.yaml declaration. A tool the model can call needs a schema from somewhere.`,
    );
  }
  const decls: ToolSchema[] = list
    .map((tool) => ({ name: tool.name, description: tool.description as string, schema: tool.schema as Record<string, unknown> }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    ...ctx,
    toolDecls: decls,
    configHash: hashValue({
      systemPrompt: ctx.systemPrompt,
      policy: ctx.policy,
      examples: ctx.examples,
      tools: decls,
    }),
  };
}

function effectiveLimits(base: HarnessLimits, budget: RunInput["budget"]): HarnessLimits {
  if (budget === undefined) return base;
  return {
    ...base,
    maxSteps: budget.maxSteps ?? base.maxSteps,
    maxCostUsd: budget.maxCostUsd ?? base.maxCostUsd,
  };
}

function shapeOf(input: RunInput): RunMetrics["shape"] {
  return input.shape ?? "converse";
}

function accumulate(
  totals: {
    tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number; costMicro: number;
    providerCostMicro: number; providerCostSteps: number;
    reasoningTokens: number; reasoningSteps: number;
  },
  costMicro: number,
  usage: Usage,
  providerCostUsd?: number,
  reasoningTokens?: number,
): void {
  totals.tokensIn += usage.tokensIn;
  totals.tokensOut += usage.tokensOut;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.costMicro += costMicro;
  if (providerCostUsd !== undefined) {
    totals.providerCostMicro += Math.round(providerCostUsd * 1_000_000);
    totals.providerCostSteps += 1;
  }
  if (reasoningTokens !== undefined) {
    totals.reasoningTokens += reasoningTokens;
    totals.reasoningSteps += 1;
  }
}

function abortOrHarnessError(e: unknown, signal: AbortSignal): HarnessError {
  if (signal.aborted) return new HarnessError("aborted", "run aborted");
  if (isHarnessError(e)) return e;
  return new HarnessError("provider_error", (e as Error).message ?? "provider failed", {}, { cause: e });
}

/** The journaled form of a binding result: what a replay reads back, and nothing else. */
interface InvokeOutputRecord {
  capability: ModelCapability;
  provider: string;
  model: string;
  unit: BillingUnit;
  quantity: number;
  costMicros: number;
  providerCostUsd?: number;
  estimateMicros?: number;
  text?: string;
  artifactId?: string;
  mime?: string;
  url?: string;
}

interface RecordOutcome {
  runId: string;
  key: string;
  callId: string;
  capability: ModelCapability;
  attachment: Attachment | undefined;
  outcome: BindingOutcome;
  estimateMicros: number;
  startedAt: number;
  replayed: boolean;
}

/**
 * A submitted but unfinished job, as it sits in the journal. `invoke` reads this back
 * to continue the job in a process that never saw the submit.
 */
interface PendingInvokeOutput extends InvokeOutputRecord {
  pending: true;
  job: SubmittedJob;
  submittedAt: number;
}

function isPendingOutput(output: InvokeOutputRecord): output is PendingInvokeOutput {
  const job = (output as { job?: { statusUrl?: unknown; responseUrl?: unknown } }).job;
  return (
    (output as { pending?: unknown }).pending === true &&
    job !== undefined &&
    typeof job.statusUrl === "string" &&
    typeof job.responseUrl === "string"
  );
}

function isInvokeOutput(value: unknown): value is InvokeOutputRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["capability"] === "string" &&
    typeof record["provider"] === "string" &&
    typeof record["model"] === "string" &&
    typeof record["unit"] === "string" &&
    typeof record["quantity"] === "number" &&
    typeof record["costMicros"] === "number"
  );
}

/** The public shape of a journaled invoke, so a replay returns what the first call did. */
function toInvokeResult(output: InvokeOutputRecord, runId: string): Omit<InvokeResult, "replayed"> {
  return {
    runId,
    capability: output.capability,
    provider: output.provider,
    model: output.model,
    unit: output.unit,
    quantity: output.quantity,
    costMicros: output.costMicros,
    ...(output.providerCostUsd === undefined ? {} : { providerCostUsd: output.providerCostUsd }),
    ...(output.estimateMicros === undefined ? {} : { estimateMicros: output.estimateMicros }),
    ...(output.text === undefined ? {} : { text: output.text }),
    ...(output.artifactId === undefined ? {} : { artifactId: output.artifactId }),
    ...(output.mime === undefined ? {} : { mime: output.mime }),
    ...(output.url === undefined ? {} : { url: output.url }),
  };
}

/** The description inside a journaled `video.describe` result. */
function descriptionOf(output: unknown): string | undefined {
  if (output === null || typeof output !== "object") return undefined;
  const text = (output as { text?: unknown }).text;
  return typeof text === "string" && text !== "" ? text : undefined;
}

/**
 * A description is tail text on every step of the run, so it is capped. The cap
 * is applied before the result is journaled, so a replay carries the same text.
 */
function clampDescription(text: string): string {
  if (text.length <= MAX_DESCRIPTION_CHARS) return text;
  return `${text.slice(0, MAX_DESCRIPTION_CHARS)}\n[description truncated]`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function buildResult(
  runId: string,
  status: RunStatus,
  reason: string | undefined,
  output: unknown,
  metrics: RunMetrics,
  events: Event[],
  steps: StepRecord[],
  artifacts: MediaResult[],
): RunResult {
  return {
    runId,
    status,
    ...(reason === undefined ? {} : { reason }),
    output,
    metrics,
    events,
    steps,
    artifacts,
  };
}

/**
 * The result of a run the journal already finished. Everything is derived from
 * the journal, media included: an artifact is a tool result with provenance, and
 * its cost is the cost that result carried.
 */
function toResult(
  record: NonNullable<Awaited<ReturnType<Store["getRun"]>>>,
  status: RunStatus,
  reason: string | undefined,
  output: unknown,
): RunResult {
  const usage = record.steps.reduce(
    (acc, step) => ({
      tokensIn: acc.tokensIn + step.tokensIn,
      tokensOut: acc.tokensOut + step.tokensOut,
      cacheRead: acc.cacheRead + step.cacheReadTokens,
      cacheWrite: acc.cacheWrite + step.cacheWriteTokens,
      costMicro: acc.costMicro + step.costMicroUsd,
      ttft: acc.ttft ?? step.ttftMs,
    }),
    { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costMicro: 0, ttft: null as number | null },
  );

  const artifacts: MediaResult[] = [];
  let mediaCostMicro = 0;
  for (const result of record.results) {
    if (!result.ok) continue;
    const provenance = mediaProvenance(result.tool, result.output);
    if (provenance === null) continue;
    mediaCostMicro += provenance.costMicroUsd;
    if (provenance.artifact !== null) artifacts.push(provenance.artifact);
  }

  return {
    runId: record.init.runId,
    status,
    ...(reason === undefined ? {} : { reason }),
    output,
    metrics: {
      ttftMs: usage.ttft,
      steps: record.steps.length,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      llmCostUsd: microToUsd(usage.costMicro),
      mediaCostUsd: microToUsd(mediaCostMicro),
      costUsd: microToUsd(usage.costMicro + mediaCostMicro),
      appPrefixHash: record.init.appPrefixHash,
      userBlockHash: record.init.userBlockHash,
      prefixTokensEst: record.init.prefixTokensEst,
      shape: record.init.shape,
    },
    events: record.events ?? [],
    steps: record.steps,
    artifacts,
  };
}

export { estimateTokens };

/**
 * Validate an answer against a run's contract. Code fences are stripped because models
 * add them even when told not to — refusing that would spend a repair on punctuation.
 */
function checkContract(
  contract: Contract,
  text: string,
): { ok: true; value: unknown } | { ok: false; issues: ValidationIssue[] } {
  const stripped = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/, "")
    .trim();
  let value: unknown;
  try {
    value = JSON.parse(stripped);
  } catch {
    return { ok: false, issues: [{ path: "$", message: "the answer is not JSON" }] };
  }
  const issues = validateAgainstSchema(contract.schema, value);
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "artifact";
  }
}

/** `PollOptions` (public) → `BindingDeps` fields (internal). Call overrides harness. */
function pollDeps(base: PollOptions | undefined, override: PollOptions | undefined): {
  pollMaxWaitMs?: number;
  pollIntervalMs?: number;
  pollBackoff?: number;
  pollMaxIntervalMs?: number;
} {
  const merged = { ...base, ...override };
  return {
    ...(merged.maxWaitMs === undefined ? {} : { pollMaxWaitMs: merged.maxWaitMs }),
    ...(merged.intervalMs === undefined ? {} : { pollIntervalMs: merged.intervalMs }),
    ...(merged.backoff === undefined ? {} : { pollBackoff: merged.backoff }),
    ...(merged.maxIntervalMs === undefined ? {} : { pollMaxIntervalMs: merged.maxIntervalMs }),
  };
}

/** The model's arguments, parsed if they parse: a record keeps what was asked, not a string. */
function parseArgsLenient(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}
