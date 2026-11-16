import type { ChatEvent, ChatMessage, ChatRequest, Pricing, Provider, ToolSchema } from "../types.ts";
import { estimateTokens } from "../util/canonical.ts";

/**
 * A deterministic provider that behaves like a real one in the ways that matter:
 *
 * - it streams, in small chunks, with tool arguments split mid-JSON (the edge
 *   case that breaks hand-rolled assembly);
 * - it charges for cache reads only when the *prefix* matches the previous
 *   request, which is the mechanism the whole packager exists to earn;
 * - it counts tokens by a documented estimator, so a run's cost is reproducible.
 *
 * Every offline test, the eval runner and `bench` run against this, so the
 * numbers a developer sees locally and the numbers CI asserts are the same
 * numbers from the same code path.
 */

export interface MockTurn {
  text?: string;
  toolCalls?: Array<{ id?: string; name: string; args: unknown }>;
  usage?: Partial<{
    tokensIn: number;
    tokensOut: number;
    cacheRead: number;
    cacheWrite: number;
    providerCostUsd: number;
    reasoningTokens: number;
  }>;
  finishReason?: "stop" | "tool_calls" | "length" | "error";
  /** Throw instead of emitting, to exercise provider failure paths. */
  error?: string;
}

export interface MockOptions {
  name?: string;
  pricing?: Pricing;
  /** Decides the response. Default: echo the last user message. */
  turn?: (req: ChatRequest, turnIndex: number) => MockTurn | Promise<MockTurn>;
  /** Emit text in chunks of this many characters. */
  chunkSize?: number;
  /** Artificial delay before the first event, to make TTFT measurable. */
  latencyMs?: number;
  /** Simulate the provider's prefix cache. Default true. */
  cache?: boolean;
}

/** docs/MEDIA.md §5, the `mock` row: every modality is described, none is sent. */
export const MOCK_MEDIA = { image: true, audio: true, video: true } as const;

const DEFAULT_PRICING: Pricing = {
  inputPerMTok: 0.15,
  cachedInputPerMTok: 0.075,
  outputPerMTok: 0.6,
  minCacheableTokens: 64,
};

export function mockProvider(options: MockOptions = {}): Provider {
  const chunkSize = options.chunkSize ?? 6;
  const pricing = options.pricing ?? DEFAULT_PRICING;
  // Per-instance, like a provider account. Not module state: two harnesses in
  // one process must not share a cache.
  let previousPrefix = "";
  let callCount = 0;

  return {
    name: options.name ?? "mock",
    defaultModel: options.name ?? "mock",
    pricing,
    // docs/MEDIA.md §5, the `mock` row: it "sees name + metadata" for every
    // modality, because the tail is the only place media is described to it.
    media: MOCK_MEDIA,
    responseFormat: { jsonObject: true, jsonSchema: true },

    async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      const systemBytes = req.system.map((s) => s.text).join("\n\n");
      const cached = cacheablePrefixChars(previousPrefix, systemBytes, pricing.minCacheableTokens ?? 1024, options.cache !== false);
      previousPrefix = systemBytes;

      // Scripting unit: the number of stream calls made to this instance. A
      // repair retry is a call, which is exactly what a test wants to count.
      const turnIndex = callCount;
      callCount += 1;
      if (options.latencyMs !== undefined && options.latencyMs > 0) {
        await sleep(options.latencyMs, signal);
      }

      const turn = options.turn !== undefined ? await options.turn(req, turnIndex) : defaultTurn(req, turnIndex);
      if (turn.error !== undefined) {
        throw new Error(turn.error);
      }

      const totalInChars = systemBytes.length + req.messages.reduce((n, m) => n + contentLength(m.content), 0);
      const totalIn = estimateTokens("x".repeat(totalInChars));
      const cacheRead = Math.min(cached, totalIn);
      const usage = {
        tokensIn: turn.usage?.tokensIn ?? Math.max(0, totalIn - cacheRead),
        tokensOut: turn.usage?.tokensOut ?? estimateTokens(turn.text ?? ""),
        cacheRead: turn.usage?.cacheRead ?? cacheRead,
        cacheWrite: turn.usage?.cacheWrite ?? 0,
        // Passed through only when the script asks for it, so a test can prove that
        // "not reported" stays undefined rather than becoming a false zero.
        ...(turn.usage?.providerCostUsd === undefined ? {} : { providerCostUsd: turn.usage.providerCostUsd }),
        ...(turn.usage?.reasoningTokens === undefined ? {} : { reasoningTokens: turn.usage.reasoningTokens }),
      };

      const text = turn.text ?? "";
      for (let i = 0; i < text.length; i += chunkSize) {
        if (signal.aborted) return;
        yield { t: "text", text: text.slice(i, i + chunkSize) };
      }

      const calls = turn.toolCalls ?? [];
      for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index] as { id?: string; name: string; args: unknown };
        const id = call.id ?? `call_${String(turnIndex)}_${String(index)}`;
        const argsJson = JSON.stringify(call.args ?? {});
        yield { t: "tool.delta", index, id, name: call.name };
        // Split the arguments across frames, mid-JSON, exactly like a real provider.
        const parts = splitInto(argsJson, 3);
        for (const part of parts) {
          if (signal.aborted) return;
          yield { t: "tool.delta", index, argsFragment: part };
        }
      }

      yield { t: "usage", ...usage };
      yield {
        t: "done",
        finishReason: turn.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop"),
      };
    },
  };
}

function defaultTurn(req: ChatRequest, turnIndex: number): MockTurn {
  const last = [...req.messages].reverse().find((m) => m.role === "user");
  const content = last === undefined ? "" : textOfContent(last.content);
  // Only the request section decides *what to do*: the attachment blocks below it
  // describe media, and "image/png" in a metadata line is not a request to draw.
  const request = requestSection(content);

  // The zero-config demo should show a tool round, not a canned echo: if the app
  // declared tools and the input reads like a lookup or a generation, call one once.
  const tools = req.tools ?? [];
  if (turnIndex === 0 && tools.length > 0 && INTENT.test(request)) {
    const chosen = pickTool(tools, request);
    if (chosen !== null) {
      const args = demoArgs(chosen.schema, request, content);
      if (args !== null) return { toolCalls: [{ name: chosen.name, args }] };
    }
  }

  if (req.responseFormat?.type === "json_schema") {
    // Conforming on purpose: offline tests can then assert the whole contract path
    // (validate → accept) without a provider that supports schemas.
    return { text: JSON.stringify(objectFromSchema(req.responseFormat.json_schema.schema)) };
  }
  if (req.responseFormat?.type === "json_object") {
    return { text: JSON.stringify({ ok: true, input: content.slice(0, 200) }) };
  }

  // Answer out of the tool result when there is one: the zero-config demo should
  // look like an assistant that used its tool, not like an echo.
  const toolMessage = [...req.messages].reverse().find((m) => m.role === "tool");
  const toolText = toolMessage === undefined ? "" : textOfContent(toolMessage.content);
  if (toolText !== "") {
    return { text: `Based on the tool result: ${toolText.slice(0, 300)}` };
  }

  return { text: `mock reply (${String(content.length)} chars of input)` };
}

/** The request block of a tail, without the attachment metadata beneath it. */
function requestSection(content: string): string {
  const after = content.includes("# Request") ? (content.split("# Request").at(-1) ?? content) : content;
  return (after.split("\n\n# ")[0] ?? "").trim();
}

/** Inputs that should produce a tool call in the demo, and never a bare echo. */
const INTENT =
  /\b(find|search|look up|flight|hotel|book|price|refund|generate|draw|image|picture|transcribe|speak|voice|audio|clip)\b/i;

/**
 * Prefer a tool whose *name* shares a word with the request (`generate_image` for
 * "draw me an image"), then a read-shaped one, then whatever is first. Without
 * this, adding media tools to an app would make the demo book a seat to say hello.
 */
function pickTool(tools: ToolSchema[], content: string): ToolSchema | null {
  const words = new Set(content.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== ""));
  // Most name-parts matched wins: "generate a video clip" reaches generate_video
  // and not generate_image, which shares the verb but not the noun.
  let best: { tool: ToolSchema; score: number } | null = null;
  for (const tool of tools) {
    const score = tool.name.split("_").filter((part) => part.length > 3 && words.has(part)).length;
    if (score > 0 && (best === null || score > best.score)) best = { tool, score };
  }
  if (best !== null) return best.tool;
  const readShaped = tools.find((tool) => /^(search|find|list|get|read|lookup)/i.test(tool.name));
  if (readShaped !== undefined) return readShaped;
  return tools[0] ?? null;
}

/** The text of a message, whichever shape its content arrived in. */
function textOfContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** Characters, not pixels: an attachment contributes no text to the estimate. */
function contentLength(content: ChatMessage["content"]): number {
  if (typeof content === "string") return content.length;
  return content.reduce((total, part) => total + (part.type === "text" ? part.text.length : 0), 0);
}

/** Fill every required string property with the user's own words, so the call validates. */
function demoArgs(schema: Record<string, unknown>, request: string, tail: string): Record<string, unknown> | null {
  const properties = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : Object.keys(properties);
  const text = request.slice(0, 200);

  const args: Record<string, unknown> = {};
  for (const key of required) {
    const property = properties[key];
    if (property === undefined || property["type"] !== "string") return null;
    if (key === "attachment_id" || key === "reference_id") {
      // What a real model does with the tail: read the id out of the metadata
      // block and pass it back. The mock reads it the same way, no cheating.
      const id = /"id":"(att_[^"]+)"/.exec(tail)?.[1];
      if (id === undefined) return null;
      args[key] = id;
      continue;
    }
    args[key] = text;
  }
  return Object.keys(args).length === 0 ? {} : args;
}

/**
 * The provider caches an exact prefix, so the hit length is the longest common
 * prefix with the previous request — everything after a volatile field is cold.
 */
export function cacheablePrefixChars(
  previous: string,
  next: string,
  minCacheableTokens: number,
  enabled = true,
): number {
  if (!enabled || previous === "") return 0;
  const limit = Math.min(previous.length, next.length);
  let i = 0;
  while (i < limit && previous.charCodeAt(i) === next.charCodeAt(i)) i += 1;
  return estimateTokens("x".repeat(i)) >= minCacheableTokens ? i : 0;
}

function splitInto(text: string, parts: number): string[] {
  if (text.length <= parts) return [text];
  const size = Math.ceil(text.length / parts);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

/** Convenience for tests: a provider whose replies are a fixed list. */
export function scriptedProvider(turns: MockTurn[], options: Omit<MockOptions, "turn"> = {}): Provider {
  return mockProvider({
    ...options,
    turn: (_req, index) => turns[Math.min(index, turns.length - 1)] ?? { text: "done" },
  });
}

export function textMessage(role: ChatMessage["role"], content: string): ChatMessage {
  return { role, content };
}

/** A minimal value that satisfies a schema: enough to exercise a contract offline. */
export function objectFromSchema(schema: Record<string, unknown>): unknown {
  const type = schema["type"];
  if (type === "object" || schema["properties"] !== undefined) {
    const props = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>;
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(props)) out[key] = objectFromSchema(sub);
    return out;
  }
  if (type === "array") return [];
  if (type === "number" || type === "integer") return 0;
  if (type === "boolean") return true;
  if (type === "null") return null;
  const first = schema["enum"];
  if (Array.isArray(first) && first.length > 0) return first[0];
  return "mock";
}
