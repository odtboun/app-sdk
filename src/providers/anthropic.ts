import { HarnessError } from "../errors.ts";
import { assertMediaInput, base64Of, findAttachment, requireAttachmentBytes } from "../media/attachments.ts";
import type {
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ContentPart,
  MediaInputCapabilities,
  Pricing,
  Provider,
} from "../types.ts";
import { assertPricing } from "../util/money.ts";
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

/** docs/MEDIA.md §5, the `anthropic` row: images native, audio and video fail closed. */
export const ANTHROPIC_MEDIA: MediaInputCapabilities = { image: true, audio: false, video: false };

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
  assertPricing(pricing, "anthropicProvider");

  return {
    name: "anthropic",
    defaultModel,
    pricing,
    media: ANTHROPIC_MEDIA,
    // No response_format on the Messages API: better to refuse than to send a request
    // that silently drops what the caller asked for.
    responseFormat: { jsonObject: false, jsonSchema: false },

    async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      if (req.responseFormat !== undefined) {
        throw new HarnessError(
          "schema_unsupported",
          `anthropic has no response_format on the Messages API, so ${req.responseFormat.type} would have been dropped silently. Use \`contract\` on the run instead — the loop states the schema and validates the answer — or a provider that supports it.`,
          { provider: "anthropic", requested: req.responseFormat.type },
        );
      }
      // Mapping happens before the fetch: an audio or video part is a typed
      // `media_unsupported` here, never a 400 after the request was paid for.
      const messages = await toAnthropicMessages(req.messages, req, "anthropic");
      const body = {
        model: req.model === "" ? defaultModel : req.model,
        max_tokens: req.maxTokens ?? options.maxTokens ?? 4096,
        stream: true,
        system: req.system.map((segment) => ({
          type: "text",
          text: segment.text,
          ...(segment.breakpoint === true ? { cache_control: { type: "ephemeral" } } : {}),
        })),
        messages,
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
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
    }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

type Turn = { role: "user" | "assistant"; content: Block[] };

async function toAnthropicMessages(
  messages: ChatMessage[],
  req: ChatRequest,
  providerName: string,
): Promise<Turn[]> {
  const out: Turn[] = [];

  for (const message of messages) {
    if (message.role === "system") continue; // system is a top-level field

    if (message.role === "tool") {
      const block: Block = {
        type: "tool_result",
        tool_use_id: message.toolCallId ?? "",
        content: typeof message.content === "string" ? message.content : textOfParts(message.content),
      };
      const last: Turn | undefined = out[out.length - 1];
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
    blocks.push(...(await toAnthropicBlocks(message.content, req, providerName)));
    for (const call of message.toolCalls ?? []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parseArgs(call.args) });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "(empty)" });
    out.push({ role: message.role === "assistant" ? "assistant" : "user", content: blocks });
  }

  return out;
}

/** Text first, then each image in the order the caller listed it. */
async function toAnthropicBlocks(
  content: ChatMessage["content"],
  req: ChatRequest,
  providerName: string,
): Promise<Block[]> {
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];

  const blocks: Block[] = [];
  for (const part of content as ContentPart[]) {
    if (part.type === "text") {
      if (part.text !== "") blocks.push({ type: "text", text: part.text });
      continue;
    }
    const attachment = findAttachment(req, part.ref);
    assertMediaInput(providerName, ANTHROPIC_MEDIA, attachment);
    if (attachment.url !== undefined) {
      blocks.push({ type: "image", source: { type: "url", url: attachment.url } });
      continue;
    }
    // The only modality past the capability check is image, so the media type is
    // one of the four Anthropic documents.
    blocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: attachment.mime,
        data: base64Of(await requireAttachmentBytes(req, attachment)),
      },
    });
  }
  return blocks;
}

function textOfParts(parts: ContentPart[]): string {
  return parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function parseArgs(raw: string): unknown {
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}
