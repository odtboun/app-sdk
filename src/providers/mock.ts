import type { ChatEvent, ChatMessage, ChatRequest, Pricing, Provider } from "../types.ts";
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
  usage?: Partial<{ tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number }>;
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

      const totalInChars = systemBytes.length + req.messages.reduce((n, m) => n + m.content.length, 0);
      const totalIn = estimateTokens("x".repeat(totalInChars));
      const cacheRead = Math.min(cached, totalIn);
      const usage = {
        tokensIn: turn.usage?.tokensIn ?? Math.max(0, totalIn - cacheRead),
        tokensOut: turn.usage?.tokensOut ?? estimateTokens(turn.text ?? ""),
        cacheRead: turn.usage?.cacheRead ?? cacheRead,
        cacheWrite: turn.usage?.cacheWrite ?? 0,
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
  const content = last?.content ?? "";

  // The zero-config demo should show a tool round, not a canned echo: if the app
  // declared tools and the input reads like a lookup, call the first one once.
  const tools = req.tools ?? [];
  if (turnIndex === 0 && tools.length > 0 && /\b(find|search|look up|flight|hotel|book|price|refund)\b/i.test(content)) {
    // Prefer a read-shaped tool: the demo should not book a seat to say hello.
    const chosen =
      tools.find((t) => /^(search|find|list|get|read|lookup)/i.test(t.name)) ?? (tools[0] as { name: string; schema: Record<string, unknown> });
    const args = demoArgs(chosen.schema, content);
    if (args !== null) return { toolCalls: [{ name: chosen.name, args }] };
  }

  if (req.responseFormat?.type === "json_object") {
    return { text: JSON.stringify({ ok: true, input: content.slice(0, 200) }) };
  }

  // Answer out of the tool result when there is one: the zero-config demo should
  // look like an assistant that used its tool, not like an echo.
  const toolMessage = [...req.messages].reverse().find((m) => m.role === "tool");
  if (toolMessage !== undefined && toolMessage.content !== "") {
    return { text: `Based on the tool result: ${toolMessage.content.slice(0, 300)}` };
  }

  return { text: `mock reply (${String(content.length)} chars of input)` };
}

/** Fill every required string property with the user's own words, so the call validates. */
function demoArgs(schema: Record<string, unknown>, content: string): Record<string, unknown> | null {
  const properties = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : Object.keys(properties);
  const request = content.includes("# Request") ? (content.split("# Request").at(-1) ?? content) : content;
  const text = request.trim().replace(/^# Request\s*/, "").slice(0, 200);

  const args: Record<string, unknown> = {};
  for (const key of required) {
    const property = properties[key];
    if (property === undefined || property["type"] !== "string") return null;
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
