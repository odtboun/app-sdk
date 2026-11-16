import { HarnessError } from "../errors.ts";
import {
  assertMediaInput,
  base64Of,
  dataUrlFor,
  findAttachment,
  openAiAudioFormat,
  requireAttachmentBytes,
} from "../media/attachments.ts";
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
 * OpenAI (and anything OpenAI-compatible: DeepSeek, OpenRouter, Groq, vLLM).
 *
 * Two normalisations live here and nowhere else:
 *
 * - `prompt_tokens` **includes** cached tokens, so `tokensIn` is
 *   `prompt_tokens - cached_tokens`. Getting this wrong double-charges every
 *   cached request and makes the hit rate read as >100%.
 * - OpenAI's cache is automatic above ~1024 tokens, so there is no cache marker
 *   to send. The only lever is byte order, which the packager already owns.
 */

export interface OpenAICompatibleOptions {
  apiKey: string;
  /** Default `https://api.openai.com/v1`. Set this for OpenRouter et al. */
  baseUrl?: string;
  model?: string;
  pricing?: Pricing;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  maxTokens?: number;
}

/**
 * A price snapshot, not a truth. Providers change prices; pass `pricing` if you
 * bill on it. Cache read is discounted 50% here, which is the OpenAI rate for
 * cached input on the models listed.
 */
export const OPENAI_PRICING: Record<string, Pricing> = {
  "gpt-4o-mini": { inputPerMTok: 0.15, cachedInputPerMTok: 0.075, outputPerMTok: 0.6, minCacheableTokens: 1024 },
  "gpt-4o": { inputPerMTok: 2.5, cachedInputPerMTok: 1.25, outputPerMTok: 10, minCacheableTokens: 1024 },
  "gpt-4.1-mini": { inputPerMTok: 0.4, cachedInputPerMTok: 0.1, outputPerMTok: 1.6, minCacheableTokens: 1024 },
  "gpt-4.1": { inputPerMTok: 2, cachedInputPerMTok: 0.5, outputPerMTok: 8, minCacheableTokens: 1024 },
};

const FALLBACK_PRICING: Pricing = { inputPerMTok: 0.15, cachedInputPerMTok: 0.075, outputPerMTok: 0.6 };

/** docs/MEDIA.md §5, the `openai` row: image and audio native, video fails closed. */
export const OPENAI_MEDIA: MediaInputCapabilities = { image: true, audio: true, video: false };

interface OpenAIDelta {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
    /** OpenRouter's own receipt for the request, in USD. */
    cost?: number;
  } | null;
}

export function openAICompatibleProvider(options: OpenAICompatibleOptions): Provider {
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const defaultModel = options.model ?? "gpt-4o-mini";
  const pricing = options.pricing ?? OPENAI_PRICING[defaultModel] ?? FALLBACK_PRICING;
  assertPricing(pricing, "openAICompatibleProvider");
  const name = options.headers?.["x-provider-name"] ?? "openai";

  return {
    name,
    defaultModel,
    pricing,
    media: OPENAI_MEDIA,
    responseFormat: { jsonObject: true, jsonSchema: true },

    async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      // Built before the fetch on purpose: an unsupported modality or a missing
      // blob is a typed error here, not a 400 from the provider after the spend.
      const messages = await toOpenAIMessages(req, name);
      const body = {
        model: req.model === "" ? defaultModel : req.model,
        stream: true,
        stream_options: { include_usage: true },
        messages,
        ...(req.tools !== undefined && req.tools.length > 0
          ? {
              tools: req.tools.map((t) => ({
                type: "function" as const,
                function: { name: t.name, description: t.description, parameters: t.schema },
              })),
              tool_choice: "auto" as const,
            }
          : {}),
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
        ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
        ...(req.responseFormat === undefined ? {} : { response_format: req.responseFormat }),
      };

      const response = await openStream({
        provider: name,
        url: `${baseUrl}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}`, ...options.headers },
        body,
        signal,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });

      let usage: { tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number } | null = null;
      let finish: ChatEvent & { t: "done" } = { t: "done", finishReason: "stop" };

      for await (const frame of readSse(response, signal)) {
        if (frame.data === "[DONE]") break;
        const parsed = parseJsonFrame<OpenAIDelta & { error?: { message?: string } }>(frame.data, name);
        // OpenAI can report an error as a stream frame rather than a status code.
        if (parsed.error !== undefined) {
          throw new HarnessError("provider_error", `${name}: ${parsed.error.message ?? "stream error"}`, {
            provider: name,
          });
        }

        if (parsed.usage !== undefined && parsed.usage !== null) {
          const promptTokens = parsed.usage.prompt_tokens ?? 0;
          const cached = parsed.usage.prompt_tokens_details?.cached_tokens ?? 0;
          const reasoning = parsed.usage.completion_tokens_details?.reasoning_tokens;
          const receipt = parsed.usage.cost;
          usage = {
            tokensIn: Math.max(0, promptTokens - cached),
            tokensOut: parsed.usage.completion_tokens ?? 0,
            cacheRead: cached,
            cacheWrite: 0,
            // Both are optional on purpose: absent means "the provider did not say",
            // which a caller must not read as zero.
            ...(typeof receipt === "number" && Number.isFinite(receipt) ? { providerCostUsd: receipt } : {}),
            ...(typeof reasoning === "number" && Number.isFinite(reasoning) ? { reasoningTokens: reasoning } : {}),
          };
        }

        const choice = parsed.choices?.[0];
        if (choice === undefined) continue;

        const delta = choice.delta;
        if (delta?.content !== undefined && delta.content !== null && delta.content !== "") {
          yield { t: "text", text: delta.content };
        }

        for (const call of delta?.tool_calls ?? []) {
          const index = call.index ?? 0;
          const fragment: ChatEvent = { t: "tool.delta", index };
          if (call.id !== undefined) fragment.id = call.id;
          if (call.function?.name !== undefined) fragment.name = call.function.name;
          if (call.function?.arguments !== undefined) fragment.argsFragment = call.function.arguments;
          yield fragment;
        }

        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          finish = { t: "done", finishReason: mapFinish(choice.finish_reason) };
        }
      }

      if (usage !== null) yield { t: "usage", ...usage };
      yield finish;
    },
  };
}

function mapFinish(reason: string): "stop" | "tool_calls" | "length" | "error" {
  if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
  if (reason === "length") return "length";
  if (reason === "stop") return "stop";
  return "error";
}

async function toOpenAIMessages(req: ChatRequest, providerName: string): Promise<unknown[]> {
  const out: unknown[] = [];
  if (req.system.length > 0) {
    // Concatenation is the OpenAI shape: one system message, prefix first. The
    // bytes are identical to the segmented form, which is why a cache hit is
    // still earned here even though there is no marker to place.
    out.push({ role: "system", content: req.system.map((s) => s.text).join("\n\n") });
  }
  for (const message of req.messages) {
    out.push(await toOpenAIMessage(message, req, providerName));
  }
  return out;
}

async function toOpenAIMessage(message: ChatMessage, req: ChatRequest, providerName: string): Promise<unknown> {
  // A string stays a string: the text-only request serialises exactly as it did
  // before media existed, down to the bytes on the wire.
  const content =
    typeof message.content === "string" ? message.content : await toOpenAIParts(message.content, req, providerName);

  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId ?? "",
      content,
    };
  }
  if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: content === "" ? null : content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args },
      })),
    };
  }
  return { role: message.role, content };
}

/**
 * `{type:'image_url', image_url:{url}}` and
 * `{type:'input_audio', input_audio:{data, format}}` — the two native shapes in
 * docs/MEDIA.md §5. Anything this provider does not take throws here, before the
 * request leaves the process.
 */
async function toOpenAIParts(parts: ContentPart[], req: ChatRequest, providerName: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      out.push({ type: "text", text: part.text });
      continue;
    }
    const attachment = findAttachment(req, part.ref);
    assertMediaInput(providerName, OPENAI_MEDIA, attachment);

    if (attachment.modality === "image") {
      // A URL is cheaper than base64 and OpenAI accepts both; bytes win only
      // when there is no link to send.
      const url = attachment.url ?? dataUrlFor(attachment.mime, await requireAttachmentBytes(req, attachment));
      out.push({ type: "image_url", image_url: { url } });
      continue;
    }
    // Audio: OpenAI wants the base64 payload and a bare format name.
    const format = openAiAudioFormat(attachment.mime);
    const bytes = await requireAttachmentBytes(req, attachment);
    out.push({ type: "input_audio", input_audio: { data: base64Of(bytes), format } });
  }
  return out;
}

export function assertOpenAIKey(key: string | undefined): string {
  if (key === undefined || key.trim() === "") {
    throw new HarnessError("config_invalid", "missing API key: set OPENAI_API_KEY (or pass apiKey)");
  }
  return key;
}
