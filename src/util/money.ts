import { HarnessError } from "../errors.ts";
import type { Pricing } from "../types.ts";

/**
 * Cost arithmetic, in integers.
 *
 * Prices are quoted in USD per million tokens, so `tokens × price` is already
 * micro-dollars — an exact integer. Accumulating micro-dollars means a 12-step
 * run cannot drift by a rounding error and a budget check cannot flip on one.
 */

/**
 * Prices arrive from users — and from JavaScript, where nothing type-checks them. A
 * table keyed by model where an object was expected, or a string, or NaN, makes every
 * cost NaN; that reaches the journal as a NULL and fails *after* the model call was
 * paid for. Refuse it at construction instead, where it is a typo rather than a bill.
 */
export function assertPricing(pricing: Pricing, where: string): void {
  const fields = ["inputPerMTok", "cachedInputPerMTok", "outputPerMTok", "cacheWritePerMTok"] as const;
  for (const field of fields) {
    const value = (pricing as unknown as Record<string, unknown>)[field];
    if (field === "cacheWritePerMTok" && value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new HarnessError(
        "config_invalid",
        `${where}: pricing.${field} must be a finite, non-negative number of USD per million tokens, got ${JSON.stringify(value)}. Pass one object — { inputPerMTok, cachedInputPerMTok, outputPerMTok } — not a table keyed by model.`,
        { pricing, field },
      );
    }
  }
}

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
