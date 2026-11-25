/**
 * One HTTP call, one policy.
 *
 * A 40-second render does not make the network reliable: a status poll can hit
 * a cold load balancer, and a vendor that answers 503 is telling you to come
 * back, not that the job is gone. So: bounded attempts, a timeout per attempt
 * (a fetch without one hangs until the socket dies), exponential backoff with
 * jitter, and 4xx returned to the caller untouched — a 401 or a 404 will not
 * fix itself, and retrying it just burns the request budget.
 */

export interface RetryOptions {
  /** Total attempts, including the first. */
  attempts?: number;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
}

export class FetchError extends Error {
  readonly url: string;
  readonly status: number | null;

  constructor(message: string, url: string, status: number | null, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FetchError";
    this.url = url;
    this.status = status;
  }
}

function backoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  // Half-to-full jitter: without it, every client that saw the same 503 retries in lockstep.
  return Math.round(exponential * (0.5 + Math.random() * 0.5));
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/**
 * Resolves with any response below 500 — including 4xx, which is an answer.
 * Throws `FetchError` once the attempts are spent, or immediately if the
 * caller's own signal was aborted.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const baseDelayMs = opts.baseDelayMs ?? 200;
  const maxDelayMs = opts.maxDelayMs ?? 2_000;
  const method = init.method ?? "GET";

  let last: Error = new FetchError(`${method} ${url} was never attempted`, url, null);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal === undefined || init.signal === null ? timeout : AbortSignal.any([init.signal, timeout]);

    try {
      const res = await fetch(url, { ...init, signal });
      if (res.status < 500) return res;

      // Read the body so the connection can be reused, and so the message says
      // what the vendor actually complained about.
      const detail = await res.text().catch(() => "");
      last = new FetchError(
        `${method} ${url} failed with ${res.status}${detail === "" ? "" : `: ${preview(detail)}`}`,
        url,
        res.status,
      );
    } catch (err) {
      if (init.signal?.aborted === true) {
        throw new FetchError(`${method} ${url} aborted by the caller`, url, null, { cause: err });
      }
      const reason = err instanceof Error ? err.message : String(err);
      last = new FetchError(`${method} ${url} failed with no response: ${reason}`, url, null, { cause: err });
    }

    if (attempt < attempts) {
      const delayMs = backoffMs(attempt, baseDelayMs, maxDelayMs);
      opts.onRetry?.({ attempt, delayMs, error: last });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw last;
}
