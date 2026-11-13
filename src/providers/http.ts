import { HarnessError } from "../errors.ts";

/**
 * One HTTP path for every adapter: POST JSON, expect a stream, map failures to
 * a typed error, and retry once on the statuses that mean "not now" rather than
 * "not ever".
 */

export interface StreamRequest {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Total attempts, including the first. Default 2. */
  attempts?: number;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529]);

export async function openStream(req: StreamRequest): Promise<Response> {
  const doFetch = req.fetchImpl ?? globalThis.fetch;
  const attempts = Math.max(1, req.attempts ?? 2);
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (req.signal.aborted) throw new HarnessError("aborted", "request aborted before send");
    let response: Response;
    try {
      response = await doFetch(req.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...req.headers },
        body: JSON.stringify(req.body),
        signal: req.signal,
      });
    } catch (e) {
      if (req.signal.aborted) throw new HarnessError("aborted", "request aborted");
      lastError = e;
      if (attempt < attempts) {
        await backoff(attempt, null, req.signal);
        continue;
      }
      throw new HarnessError(
        req.provider === "" ? "provider_error" : "provider_error",
        `${req.provider}: request failed — ${(e as Error).message}`,
        { provider: req.provider },
        { cause: e },
      );
    }

    if (response.ok) return response;

    const bodyText = await safeText(response);
    if (RETRYABLE.has(response.status) && attempt < attempts) {
      await backoff(attempt, response.headers.get("retry-after"), req.signal);
      continue;
    }
    throw new HarnessError(
      "provider_error",
      `${req.provider}: HTTP ${String(response.status)} — ${truncate(bodyText)}`,
      { provider: req.provider, status: response.status, body: truncate(bodyText, 2000) },
    );
  }

  throw new HarnessError("provider_error", `${req.provider}: request failed`, { provider: req.provider }, { cause: lastError });
}

async function backoff(attempt: number, retryAfter: string | null, signal: AbortSignal): Promise<void> {
  const header = retryAfter === null ? Number.NaN : Number.parseFloat(retryAfter);
  const ms = Number.isFinite(header)
    ? Math.min(header * 1000, 2000)
    : Math.min(150 * 2 ** (attempt - 1), 2000);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new HarnessError("aborted", "request aborted while retrying"));
      },
      { once: true },
    );
  });
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function truncate(text: string, limit = 500): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

/** Provider error payloads are JSON far more often than not. */
export function parseJsonFrame<T>(data: string, provider: string): T {
  try {
    return JSON.parse(data) as T;
  } catch (e) {
    throw new HarnessError(
      "provider_error",
      `${provider}: malformed stream frame — ${truncate(data, 200)}`,
      { provider, frame: truncate(data, 2000) },
      { cause: e },
    );
  }
}
