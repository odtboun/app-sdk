import { HarnessError } from "../errors.ts";
import type { ChatEvent, ChatMessage, ChatRequest, Pricing, Provider } from "../types.ts";
import { openStream, parseJsonFrame } from "./http.ts";
import { readSse } from "./sse.ts";

/**
 * Anthropic Messages API.
 *
 * The differences that matter to the harness:
 *
 * - Caching is **explicit**: a `cache_control` marker ends each cacheable block,
 *   which is exactly what the packager's two breakpoints are for.
 * - `input_tokens` **excludes** cache reads and writes (the opposite of OpenAI),
 *   so the three counts map straight across without subtraction.
 * - Tool results must arrive as a user message containing `tool_result` blocks,
 *   so consecutive tool messages are grouped into one.
 */

export interface AnthropicOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  pricing?: Pricing;
  fetchImpl?: typeof fetch;
  maxTokens?: number;
  anthropicVersion?: string;
}

export const ANTHROPIC_PRICING: Record<string, Pricing> = {
  "claude-3-5-haiku-latest": {
    inputPerMTok: 0.8,
    cachedInputPerMTok: 0.08,
    outputPerMTok: 4,
    cacheWritePerMTok: 1,
    minCacheableTokens: 1024,
  },
  "claude-sonnet-4-5": {
    inputPerMTok: 3,
    cachedInputPerMTok: 0.3,
    outputPerMTok: 15,
    cacheWritePerMTok: 3.75,
    minCacheableTokens: 1024,
  },
};

const FALLBACK_PRICING: Pricing = {
  inputPerMTok: 3,
  cachedInputPerMTok: 0.3,
  outputPerMTok: 15,
  cacheWritePerMTok: 3.75,
};

interface AnthropicEvent {
  type?: string;
  index?: number;
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  content_block?: { type?: string; id?: string; name?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  usage?: { output_tokens?: number };
  error?: { type?: string; message?: string };
}

export function anthropicProvider(options: AnthropicOptions): Provider {
  const baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const defaultModel = options.model ?? "claude-3-5-haiku-latest";
  const pricing = options.pricing ?? ANTHROPIC_PRICING[defaultModel] ?? FALLBACK_PRICING;

  return {
    name: "anthropic",
    defaultModel,
    pricing,

    async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      const body = {
        model: req.model === "" ? defaultModel : req.model,
        max_tokens: req.maxTokens ?? options.maxTokens ?? 4096,
        stream: true,
        system: req.system.map((segment) => ({
          type: "text",
          text: segment.text,
          ...(segment.breakpoint === true ? { cache_control: { type: "ephemeral" } } : {}),
        })),
        messages: toAnthropicMessages(req.messages),
        ...(req.tools !== undefined && req.tools.length > 0
          ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })) }
          : {}),
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
      };

      const response = await openStream({
        provider: "anthropic",
        url: `${baseUrl}/v1/messages`,
        headers: {
          "x-api-key": options.apiKey,
          "anthropic-version": options.anthropicVersion ?? "2023-06-01",
        },
        body,
        signal,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });

      let usage = { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0 };
      let finish: ChatEvent & { t: "done" } = { t: "done", finishReason: "stop" };

      for await (const frame of readSse(response, signal)) {
        const parsed = parseJsonFrame<AnthropicEvent>(frame.data, "anthropic");
        const type = parsed.type ?? frame.event ?? "";

        switch (type) {
          case "message_start": {
            const u = parsed.message?.usage;
            usage = {
              tokensIn: u?.input_tokens ?? 0,
              tokensOut: u?.output_tokens ?? 0,
              cacheRead: u?.cache_read_input_tokens ?? 0,
              cacheWrite: u?.cache_creation_input_tokens ?? 0,
            };
            break;
          }
          case "content_block_start": {
            if (parsed.content_block?.type === "tool_use") {
              const event: ChatEvent = { t: "tool.delta", index: parsed.index ?? 0 };
              if (parsed.content_block.id !== undefined) event.id = parsed.content_block.id;
              if (parsed.content_block.name !== undefined) event.name = parsed.content_block.name;
              yield event;
            }
            break;
          }
          case "content_block_delta": {
            const delta = parsed.delta;
            if (delta?.type === "text_delta" && delta.text !== undefined) {
              yield { t: "text", text: delta.text };
            } else if (delta?.type === "input_json_delta" && delta.partial_json !== undefined) {
              yield { t: "tool.delta", index: parsed.index ?? 0, argsFragment: delta.partial_json };
            }
            break;
          }
          case "message_delta": {
            if (parsed.usage?.output_tokens !== undefined) usage.tokensOut = parsed.usage.output_tokens;
            if (parsed.delta?.stop_reason !== undefined && parsed.delta.stop_reason !== null) {
              finish = { t: "done", finishReason: mapStop(parsed.delta.stop_reason) };
            }
            break;
          }
          case "message_stop":
            yield { t: "usage", ...usage };
            yield finish;
            return;
          case "error":
            throw new HarnessError(
              "provider_error",
              `anthropic: ${parsed.error?.type ?? "error"} — ${parsed.error?.message ?? "unknown"}`,
              { provider: "anthropic" },
            );
          default:
            break;
        }
      }

      yield { t: "usage", ...usage };
      yield finish;
    },
  };
}

function mapStop(reason: string): "stop" | "tool_calls" | "length" | "error" {
  if (reason === "tool_use") return "tool_calls";
  if (reason === "max_tokens") return "length";
  if (reason === "end_turn" || reason === "stop_sequence") return "stop";
  return "error";
}

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

function toAnthropicMessages(messages: ChatMessage[]): Array<{ role: "user" | "assistant"; content: Block[] }> {
  const out: Array<{ role: "user" | "assistant"; content: Block[] }> = [];

  for (const message of messages) {
    if (message.role === "system") continue; // system is a top-level field

    if (message.role === "tool") {
      const block: Block = {
        type: "tool_result",
        tool_use_id: message.toolCallId ?? "",
        content: message.content,
      };
      const last = out[out.length - 1];
      // Consecutive tool results are one user turn, and a tool_result cannot
      // follow an assistant turn that is itself a tool_result.
      if (last !== undefined && last.role === "user" && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }

    const blocks: Block[] = [];
    if (message.content !== "") blocks.push({ type: "text", text: message.content });
    for (const call of message.toolCalls ?? []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parseArgs(call.args) });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "(empty)" });
    out.push({ role: message.role === "assistant" ? "assistant" : "user", content: blocks });
  }

  return out;
}

function parseArgs(raw: string): unknown {
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}
