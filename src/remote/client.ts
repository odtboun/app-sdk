import { HarnessError } from "../errors.ts";
import { readSse } from "../providers/sse.ts";
import type { Event, MediaResult, RunInput, RunMetrics, RunResult, RunStatus, Shape } from "../types.ts";

/**
 * The remote adapter: the same `Harness` interface, pointed at the runtime.
 *
 * This is the whole cloud migration story for an app that already uses the local
 * harness — instead of `createHarness({ context: "./leftspin" })` you call
 * `createRemoteHarness({ baseUrl, appKey, externalUserId })`, and every call site
 * stays the same. What moves to the runtime is everything a laptop cannot do:
 * durability across machines, per-user isolation, quotas, and the journal.
 *
 * Wire contract (documented in README → "Running against a runtime"):
 *
 *   POST /v1/session              { app_key, external_user_id }      → { token, expires_at }
 *   POST /v1/runs                 { workflow, input, idempotency_key }
 *                                                                   → { run_id, stream_url }
 *   GET  /v1/runs/:id/events      SSE, `event:` = kind, `data:` = JSON, ends with
 *                                 `event: stream.end`
 *   GET  /v1/runs/:id             { id, status, output, usage? }      → the truth
 *
 * Note the deliberate asymmetry: the stream is used for text and progress, but
 * the *terminal status* is read from the run resource. Inferring "did it finish"
 * from event names would make this client break the first time the server adds
 * one, and the resource is authoritative anyway.
 */

export interface RemoteOptions {
  /** e.g. `https://api.example.com` — no trailing slash needed. */
  baseUrl: string;
  /** The app's publishable key (`pk_…`). Never a secret key: this runs on a client. */
  appKey: string;
  externalUserId: string;
  /** Runtime workflow name. Default `chat`. */
  workflow?: string;
  fetchImpl?: typeof fetch;
  /** Reuse a session instead of minting one per call. */
  session?: RemoteSession;
  /**
   * Override the event mapping when your runtime version says something this
   * client does not know yet. Returning null drops the frame.
   */
  mapEvent?: (kind: string, data: Record<string, unknown>) => Event | null;
}

export interface RemoteSession {
  token: string;
  expiresAtMs: number;
  userId?: string;
}

/** One row from `GET /v1/runs/{id}` → `tool_calls` (hosted agent runs). */
export interface RemoteToolCall {
  call_id: string;
  tool: string;
  args: unknown;
  mode: string;
  executor: string;
  status: string;
  result: unknown;
  error: string | null;
  round: number;
  idx: number;
  idempotency_key: string;
  created_at: string;
  finished_at: string | null;
}

/** Options for the hosted `agent` convenience: a bounded model ↔ tool loop. */
export interface AgentRunOptions {
  /** Model rounds before the run fails with `tool_loop_exceeded`. Default 6, max 20. */
  maxRounds?: number;
  /** Tool calls across all rounds. Default 16, max 100. */
  maxToolCalls?: number;
  signal?: AbortSignal;
  onEvent?: (event: Event) => void;
  /** Stable idempotency key so a retried request resumes the same run. */
  idempotencyKey?: string;
}

export interface ToolResultAck {
  ok: boolean;
  runId: string;
  callId: string;
  /** `completed` or `failed`; absent on a duplicate submission from older builds. */
  status?: string;
  /** True when the same result had already been recorded. */
  duplicate?: boolean;
}

const REFRESH_MARGIN_MS = 60_000;

export class RemoteHarness {
  private readonly options: Required<Pick<RemoteOptions, "baseUrl" | "appKey" | "externalUserId" | "workflow">> &
    RemoteOptions;
  private session: RemoteSession | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RemoteOptions) {
    this.options = {
      workflow: "chat",
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ""),
    };
    this.session = options.session ?? null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /** Mint (or reuse) a short-lived user token. */
  async signIn(): Promise<RemoteSession> {
    if (this.session !== null && this.session.expiresAtMs - REFRESH_MARGIN_MS > Date.now()) return this.session;

    const response = await this.fetchImpl(`${this.options.baseUrl}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_key: this.options.appKey, external_user_id: this.options.externalUserId }),
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `session: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }
    const body = (await response.json()) as {
      token?: string;
      expires_at?: number | string;
      user?: { id?: string };
    };
    if (typeof body.token !== "string") {
      throw new HarnessError("provider_error", "session: response had no token");
    }
    this.session = {
      token: body.token,
      expiresAtMs: toEpochMs(body.expires_at),
      ...(body.user?.id === undefined ? {} : { userId: body.user.id }),
    };
    return this.session;
  }

  async run(input: RunInput, opts: { signal?: AbortSignal; onEvent?: (event: Event) => void } = {}): Promise<RunResult> {
    return this.runWithWorkflow(this.options.workflow, input, opts);
  }

  /**
   * Create and await a hosted agent run (`workflow: "agent"`): a bounded,
   * journaled model ↔ tool loop on the deployment. Tool calls stream as
   * `tool.call` / `tool.completed` / `tool.failed` events; `output` is the run's
   * `{ text, tool_calls, … }` object.
   *
   * If a declared tool uses `executor: "client"`, the run parks with status
   * `waiting` and this returns the `tool.call` event carrying `callId`. Answer it
   * with `submitToolResult` or `submitToolError`, then `wait(runId)` for the
   * next stop. `docs/AGENT_TOOL_CALLS.md` has the full flow.
   */
  async agent(message: string, opts: AgentRunOptions = {}): Promise<RunResult> {
    if (message.trim() === "") {
      throw new HarnessError("config_invalid", "agent needs a non-empty message");
    }
    const payload: Record<string, unknown> = { message };
    if (opts.maxRounds !== undefined) payload["max_rounds"] = opts.maxRounds;
    if (opts.maxToolCalls !== undefined) payload["max_tool_calls"] = opts.maxToolCalls;
    return this.runWithWorkflow(
      "agent",
      {
        input: payload,
        ...(opts.idempotencyKey === undefined ? {} : { runId: opts.idempotencyKey }),
      },
      {
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        ...(opts.onEvent === undefined ? {} : { onEvent: opts.onEvent }),
      },
    );
  }

  private async runWithWorkflow(
    workflow: string,
    input: RunInput,
    opts: { signal?: AbortSignal; onEvent?: (event: Event) => void } = {},
  ): Promise<RunResult> {
    const signal = opts.signal ?? new AbortController().signal;
    const session = await this.signIn();
    const events: Event[] = [];
    const emit = (event: Event): void => {
      events.push(event);
      opts.onEvent?.(event);
    };

    const created = await this.create(input, session, signal, workflow);
    emit({
      t: "run.start",
      runId: created.runId,
      shape: shapeOf(input),
      trigger: input.trigger ?? "user",
      // The runtime owns the prompt, so these are its hashes, not ours.
      appPrefixHash: "",
      userBlockHash: null,
    });

    let steps = 0;
    let text = "";
    const artifacts: MediaResult[] = [];

    const streamUrl =
      created.streamUrl !== undefined && created.streamUrl !== ""
        ? created.streamUrl
        : `${this.options.baseUrl}/v1/runs/${created.runId}/events`;
    const response = await this.fetchImpl(streamUrl, {
      headers: { authorization: `Bearer ${session.token}`, accept: "text/event-stream" },
      signal,
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `events: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }

    for await (const frame of readSse(response, signal)) {
      const kind = frame.event ?? "";
      if (kind === "stream.end") break;
      // A run parked on a client tool or an approval is not terminal, so the
      // deployment's SSE stays open (30 min) waiting for a change. Stop here and
      // read the status from the run resource: `waiting` is a real answer.
      if (kind === "run.waiting") break;
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const mapped =
        this.options.mapEvent !== undefined ? this.options.mapEvent(kind, data) : defaultMap(kind, data);
      if (mapped === null) continue;
      if (mapped.t === "text.delta") text += mapped.text;
      if (mapped.t === "step.start") steps = Math.max(steps, mapped.step + 1);
      if (mapped.t === "media.generated") artifacts.push(artifactFrom(mapped.data));
      emit(mapped);
    }

    // The resource is the source of truth for the outcome.
    const record = await this.readRun(created.runId, session, signal);
    const status = mapStatus(record.status);
    const output = record.output ?? text;
    const metrics = metricsFrom(record, steps, shapeOf(input));

    emit({ t: "run.metrics", ...metrics });
    emit({ t: "run.end", status, ...(record.reason === undefined ? {} : { reason: record.reason }), ...(output === undefined ? {} : { output }) });

    return {
      runId: created.runId,
      status,
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      output,
      metrics,
      events,
      steps: [],
      artifacts,
    };
  }

  async *stream(input: RunInput, opts: { signal?: AbortSignal } = {}): AsyncIterable<Event> {
    const queue: Event[] = [];
    let done = false;
    let notify: (() => void) | null = null;
    const promise = this.run(input, {
      ...opts,
      onEvent: (event) => {
        queue.push(event);
        notify?.();
      },
    }).then(
      () => {
        done = true;
        notify?.();
      },
      () => {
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
  }

  async scout(): Promise<string> {
    throw new HarnessError(
      "config_invalid",
      "scout() runs inside the local loop; a remote run does its own model routing",
    );
  }

  // -------------------------------------------------------------------------

  private async create(
    input: RunInput,
    session: RemoteSession,
    signal: AbortSignal,
    workflow: string,
  ): Promise<{ runId: string; streamUrl?: string }> {
    const body: Record<string, unknown> = {
      workflow,
      // The chat workflow reads `input.message`; a string run input is that message.
      input: typeof input.input === "string" ? { message: input.input } : input.input,
    };
    // Attachments travel as ids: bytes never cross this boundary inside a
    // request body (docs/MEDIA.md §2). This requires a runtime that knows how to
    // resolve them — upload first via POST /v1/attachments, then pass the ids.
    if (input.attachments !== undefined && input.attachments.length > 0) {
      body["attachments"] = input.attachments.map((attachment) => attachment.id);
    }
    // Stable per (user, request) so a client retry after a dropped connection
    // resumes the runtime's run instead of creating a second one.
    if (input.runId !== undefined) body["idempotency_key"] = input.runId;

    const response = await this.fetchImpl(`${this.options.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `runs: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }
    const created = (await response.json()) as { run_id?: string; stream_url?: string };
    if (typeof created.run_id !== "string") {
      throw new HarnessError("provider_error", "runs: response had no run_id");
    }
    return { runId: created.run_id, ...(created.stream_url === undefined ? {} : { streamUrl: created.stream_url }) };
  }

  /** The deployment's run record: `{ run, steps, approvals, artifacts, side_effects, usage, tool_calls }`.
   * `run()` reads its outcome from here; an app reads pending approvals from it.
   */
  async getRun(runId: string): Promise<Record<string, unknown>> {
    const session = await this.signIn();
    return this.runBody(runId, session, new AbortController().signal);
  }

  /** Hosted agent tool-call rows from `GET /v1/runs/{id}` → `tool_calls`. */
  async getToolCalls(runId: string): Promise<RemoteToolCall[]> {
    const body = await this.getRun(runId);
    const rows = body["tool_calls"];
    return Array.isArray(rows) ? (rows as RemoteToolCall[]) : [];
  }

  /**
   * Answer a client-executed tool call: `POST /v1/runs/{runId}/tools/{callId}/result`
   * with `{ result }`. The run parks in `waiting` and emits `tool.call`; the
   * worker resumes from the journal after this call. Repeating the same
   * submission returns `duplicate: true`; an unknown/foreign call is a 404.
   */
  async submitToolResult(runId: string, callId: string, result: unknown): Promise<ToolResultAck> {
    return this.submitToolCall(runId, callId, { result });
  }

  /** Answer a client-executed tool call with an error message instead of a result. */
  async submitToolError(runId: string, callId: string, error: string): Promise<ToolResultAck> {
    return this.submitToolCall(runId, callId, { error });
  }

  private async submitToolCall(
    runId: string,
    callId: string,
    body: { result: unknown } | { error: string },
  ): Promise<ToolResultAck> {
    if ("error" in body && body.error.trim() === "") {
      throw new HarnessError("config_invalid", "submitToolError needs a non-empty error message");
    }
    if ("result" in body && body.result === undefined) {
      throw new HarnessError("config_invalid", "submitToolResult needs a result value");
    }
    const session = await this.signIn();
    const response = await this.fetchImpl(
      `${this.options.baseUrl}/v1/runs/${encodeURIComponent(runId)}/tools/${encodeURIComponent(callId)}/result`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new HarnessError(
        "provider_error",
        `tool result: HTTP ${String(response.status)} — ${await snippet(response)}`,
        { status: response.status, runId, callId },
      );
    }
    const parsed = (await response.json()) as {
      ok?: boolean;
      run_id?: string;
      call_id?: string;
      status?: string;
      duplicate?: boolean;
    };
    return {
      ok: parsed.ok !== false,
      runId: typeof parsed.run_id === "string" ? parsed.run_id : runId,
      callId: typeof parsed.call_id === "string" ? parsed.call_id : callId,
      ...(typeof parsed.status === "string" ? { status: parsed.status } : {}),
      ...(parsed.duplicate === true ? { duplicate: true } : {}),
    };
  }

  /**
   * Release an approval gate on a run. A run that reaches a gate finishes `run()`
   * with status `waiting`; the pending id lives in `getRun(runId).approvals`.
   */
  async approve(
    runId: string,
    approvalId: string,
    decision: "approve" | "reject" = "approve",
    note?: string,
  ): Promise<void> {
    const session = await this.signIn();
    const response = await this.fetchImpl(`${this.options.baseUrl}/v1/runs/${runId}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ approval_id: approvalId, decision, ...(note === undefined ? {} : { note }) }),
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `approve: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }
  }

  /** Cancel a run that is queued, running or waiting on an approval. */
  async cancel(runId: string): Promise<void> {
    const session = await this.signIn();
    const response = await this.fetchImpl(`${this.options.baseUrl}/v1/runs/${runId}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `cancel: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }
  }

  /**
   * Poll the run resource until it stops moving. `status` is the deployment's own:
   * `completed`, `failed`, `canceled`, or `waiting` (parked on an approval — call
   * `approve()` then `wait()` again). While it is `queued` or `running` this polls
   * every `intervalMs` until `timeoutMs`.
   */
  async wait(
    runId: string,
    opts: { intervalMs?: number; timeoutMs?: number } = {},
  ): Promise<{ runId: string; status: string; output?: unknown; reason?: string }> {
    const interval = opts.intervalMs ?? 500;
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
    for (;;) {
      const body = await this.getRun(runId);
      const record = unwrapRun(body);
      const status = typeof record.status === "string" ? record.status : "failed";
      if (status !== "queued" && status !== "running") {
        return {
          runId,
          status,
          ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
          ...(record.output === undefined ? {} : { output: record.output }),
        };
      }
      if (Date.now() >= deadline) return { runId, status };
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  private async runBody(runId: string, session: RemoteSession, signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${this.options.baseUrl}/v1/runs/${runId}`, {
      headers: { authorization: `Bearer ${session.token}` },
      signal,
    });
    if (!response.ok) {
      throw new HarnessError("provider_error", `run: HTTP ${String(response.status)} — ${await snippet(response)}`, {
        status: response.status,
      });
    }
    return (await response.json()) as Record<string, unknown>;
  }

  /** The same record, trimmed to what a run's outcome needs. */
  private async readRun(
    runId: string,
    session: RemoteSession,
    signal: AbortSignal,
  ): Promise<{ status: string; output?: unknown; reason?: string; usage?: Record<string, number> }> {
    const body = await this.runBody(runId, session, signal);
    // The deployment answers `{ run, steps, artifacts, approvals, usage }`; a
    // flat body is accepted too, because that is what an older build returned.
    const root = unwrapRun(body);
    const record: { status: string; output?: unknown; reason?: string; usage?: Record<string, number> } = {
      status: typeof root["status"] === "string" ? root["status"] : "failed",
    };
    if (root["output"] !== undefined && root["output"] !== null) record.output = root["output"];
    const reason = typeof root["reason"] === "string" ? root["reason"] : root["error"];
    if (typeof reason === "string") record.reason = reason;
    const usage = body["usage"] ?? root["usage"];
    if (usage !== undefined && typeof usage === "object" && usage !== null) {
      record.usage = usage as Record<string, number>;
    }
    return record;
  }
}

function unwrapRun(body: Record<string, unknown>): Record<string, unknown> {
  const nested = body["run"];
  return nested !== undefined && typeof nested === "object" && nested !== null
    ? (nested as Record<string, unknown>)
    : body;
}

export async function createRemoteHarness(options: RemoteOptions): Promise<RemoteHarness> {
  const harness = new RemoteHarness(options);
  await harness.signIn();
  return harness;
}

function defaultMap(kind: string, data: Record<string, unknown>): Event | null {
  if (kind === "step.started") {
    return { t: "step.start", step: typeof data["step"] === "number" ? data["step"] : 0 };
  }
  if (kind === "message" || kind === "text.delta" || kind === "token") {
    const text = typeof data["text"] === "string" ? data["text"] : typeof data["delta"] === "string" ? data["delta"] : "";
    return text === "" ? null : { t: "text.delta", text };
  }
  if (kind === "media.generated") {
    const data2 = data["data"] !== undefined && typeof data["data"] === "object" ? (data["data"] as Record<string, unknown>) : data;
    const provenance = artifactFrom(data2);
    return { t: "media.generated", data: provenance };
  }
  if (kind === "tool.call") {
    const callId = strField(data, "call_id") ?? strField(data, "id") ?? "";
    const tool = strField(data, "tool") ?? strField(data, "name") ?? "";
    const executor = strField(data, "executor");
    const mode = strField(data, "mode");
    return {
      t: "tool.call",
      id: callId,
      name: tool,
      args: data["args"] ?? {},
      callId,
      ...(executor === undefined ? {} : { executor }),
      ...(mode === undefined ? {} : { mode }),
    };
  }
  if (kind === "tool.completed") {
    const callId = strField(data, "call_id") ?? strField(data, "callId") ?? "";
    const tool = strField(data, "tool") ?? "";
    const cost = data["cost_micros"] ?? data["costMicros"];
    const reconciled = data["reconciled"];
    return {
      t: "tool.completed",
      callId,
      tool,
      result: data["result"],
      ...(typeof cost === "number" ? { costMicros: cost } : {}),
      ...(reconciled === true ? { reconciled: true } : {}),
    };
  }
  if (kind === "tool.failed") {
    const callId = strField(data, "call_id") ?? strField(data, "callId") ?? "";
    const tool = strField(data, "tool") ?? "";
    return {
      t: "tool.failed",
      callId,
      tool,
      error: typeof data["error"] === "string" ? data["error"] : "tool failed",
    };
  }
  if (kind === "tool.result") {
    return null; // local-only name; remote runs use tool.completed / tool.failed
  }
  return null;
}

function strField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === "string" ? value : undefined;
}

/** A runtime event carries the attachment metadata and provenance; that is all. */
function artifactFrom(data: Record<string, unknown>): {
  id: string;
  modality: "image" | "audio" | "video";
  mime: string;
  provider: string;
  model: string;
  costMicroUsd: number;
} {
  const str = (key: string, fallback: string): string => (typeof data[key] === "string" ? (data[key] as string) : fallback);
  const modality = str("modality", "image");
  const cost = data["costMicroUsd"] ?? data["cost_micro_usd"];
  return {
    id: str("id", ""),
    modality: modality === "audio" || modality === "video" ? modality : "image",
    mime: str("mime", "application/octet-stream"),
    provider: str("provider", "runtime"),
    model: str("model", ""),
    costMicroUsd: typeof cost === "number" ? cost : 0,
  };
}

function mapStatus(status: string): RunStatus {
  switch (status) {
    case "completed":
    case "ok":
      return "ok";
    case "canceled":
    case "cancelled":
    case "aborted":
      return "aborted";
    case "waiting":
    case "awaiting_approval":
      return "waiting";
    default:
      return "error";
  }
}

function metricsFrom(
  record: { usage?: Record<string, number> },
  steps: number,
  shape: Shape,
): RunMetrics {
  const usage = record.usage ?? {};
  const num = (key: string): number => (typeof usage[key] === "number" ? usage[key] : 0);
  // The runtime reports one total. When it also splits media out, the llm part is
  // the remainder; when it does not, the total is all tokens.
  const costUsd = num("cost_usd");
  const mediaCostUsd = num("media_cost_usd") + num("mediaCostUsd");
  return {
    ttftMs: usage["ttft_ms"] === undefined ? null : num("ttft_ms"),
    steps,
    tokensIn: num("tokens_in") + num("input_tokens"),
    tokensOut: num("tokens_out") + num("output_tokens"),
    cacheReadTokens: num("cache_read_tokens"),
    cacheWriteTokens: num("cache_write_tokens"),
    llmCostUsd: Math.max(0, costUsd - mediaCostUsd),
    mediaCostUsd,
    costUsd,
    appPrefixHash: "",
    userBlockHash: null,
    prefixTokensEst: 0,
    shape,
  };
}

function shapeOf(input: RunInput): Shape {
  return input.shape ?? "converse";
}

function toEpochMs(value: number | string | undefined): number {
  if (typeof value === "number") {
    // Seconds or milliseconds — runtime tokens are typically seconds since epoch.
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now() + 60 * 60 * 1000;
}

async function snippet(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}
