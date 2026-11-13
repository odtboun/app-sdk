import type { Pricing } from "../types.ts";

/**
 * Cost arithmetic, in integers.
 *
 * Prices are quoted in USD per million tokens, so `tokens × price` is already
 * micro-dollars — an exact integer. Accumulating micro-dollars means a 12-step
 * run cannot drift by a rounding error and a budget check cannot flip on one.
 */

export interface Usage {
  /** Uncached input tokens only. See the invariant on ChatEvent.usage. */
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  cacheWrite: number;
}

export function costMicroUsd(usage: Usage, pricing: Pricing): number {
  const write = pricing.cacheWritePerMTok ?? pricing.inputPerMTok;
  const micro =
    usage.tokensIn * pricing.inputPerMTok +
    usage.cacheRead * pricing.cachedInputPerMTok +
    usage.cacheWrite * write +
    usage.tokensOut * pricing.outputPerMTok;
  return Math.round(micro);
}

export function microToUsd(micro: number): number {
  return micro / 1_000_000;
}

export function formatUsd(micro: number, decimals = 6): string {
  return `$${(micro / 1_000_000).toFixed(decimals)}`;
}

/** Total input tokens a request was decoded on, cached or not. */
export function totalInputTokens(usage: Usage): number {
  return usage.tokensIn + usage.cacheRead + usage.cacheWrite;
}

/** Share of input tokens served from cache, 0..1. Undefined cost when there was no input. */
export function cacheHitRate(usage: Usage): number {
  const total = totalInputTokens(usage);
  return total === 0 ? 0 : usage.cacheRead / total;
}
