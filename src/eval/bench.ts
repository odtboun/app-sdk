import { buildCachePlan } from "../context/packager.ts";
import type { AppContext, CachePlan, ChatRequest, Provider } from "../types.ts";
import { costMicroUsd, microToUsd, type Usage } from "../util/money.ts";
import { estimateTokens } from "../util/canonical.ts";
import { percentile } from "./runner.ts";

/**
 * The bench that has to keep printing the same conclusion.
 *
 * Two prompt layouts, one model, the same content:
 *
 *   harness — stable prefix first (app context), then the per-user block, then
 *             the request. The prefix is byte-identical across every request, so
 *             the provider's cache hits after the first one.
 *   naive   — the timestamp and the user's input come first, the system prompt
 *             after. That is what a hand-rolled `fetch` produces, and it makes
 *             the whole prompt cold on every call.
 *
 * The numbers come from provider usage, never from arithmetic on characters,
 * which is why this can run against a live provider (`--live`) and against the
 * mock (`--simulated`) with the same code. The report says which one it is.
 */

export interface BenchOptions {
  context: AppContext;
  provider: Provider;
  model: string;
  /** Rotated through the tail so every request differs, as in production. */
  inputs?: string[];
  iterations?: number;
  maxUserBlockChars?: number;
  signal?: AbortSignal;
}

export type BenchLayout = "harness" | "naive";

export interface BenchRow {
  layout: BenchLayout;
  requests: number;
  ttftP50Ms: number;
  ttftP95Ms: number;
  tokensIn: number;
  cacheReadTokens: number;
  outputTokens: number;
  hitRate: number;
  costUsdPerRequest: number;
  costPerMillionRequests: number;
}

export interface BenchReport {
  provider: string;
  model: string;
  /** True when usage came from the deterministic mock rather than a real API. */
  simulated: boolean;
  iterations: number;
  prefixTokensEst: number;
  /** The cache-read discount implied by the provider's pricing, in percent. */
  cacheDiscountPct: number;
  rows: BenchRow[];
  /** Percentage change in cost per request, harness vs naive. Negative is cheaper. */
  deltaPct: number;
}

const DEFAULT_INPUTS = [
  "find me a flight to Lisbon in May",
  "what is the refund policy for a cancelled booking",
  "cheapest hotel near the airport tomorrow night",
  "is there a direct train from Porto to Braga",
  "book the 08:15 to Madrid for one passenger",
];

export async function bench(options: BenchOptions): Promise<BenchReport> {
  const iterations = options.iterations ?? 20;
  const inputs = options.inputs ?? DEFAULT_INPUTS;
  const plan = buildCachePlan(
    options.context,
    { input: "" },
    { maxUserBlockChars: options.maxUserBlockChars ?? 4_000 },
  );

  const harnessRow = await measure("harness", options, plan, inputs, iterations);
  const naiveRow = await measure("naive", options, plan, inputs, iterations);

  const deltaPct =
    naiveRow.costUsdPerRequest === 0
      ? 0
      : ((harnessRow.costUsdPerRequest - naiveRow.costUsdPerRequest) / naiveRow.costUsdPerRequest) * 100;

  return {
    provider: options.provider.name,
    model: options.model,
    simulated: options.provider.name === "mock",
    iterations,
    prefixTokensEst: plan.appPrefix.tokensEst,
    cacheDiscountPct:
      options.provider.pricing.inputPerMTok === 0
        ? 0
        : (1 - options.provider.pricing.cachedInputPerMTok / options.provider.pricing.inputPerMTok) * 100,
    rows: [harnessRow, naiveRow],
    deltaPct,
  };
}

async function measure(
  layout: BenchLayout,
  options: BenchOptions,
  plan: CachePlan,
  inputs: string[],
  iterations: number,
): Promise<BenchRow> {
  const signal = options.signal ?? new AbortController().signal;
  const ttfts: number[] = [];
  let tokensIn = 0;
  let cacheRead = 0;
  let outputTokens = 0;
  let costMicro = 0;

  for (let i = 0; i < iterations; i += 1) {
    const input = inputs[i % inputs.length] as string;
    const request = layout === "harness" ? harnessRequest(plan, options, input) : naiveRequest(plan, options, input, i);
    const started = Date.now();
    let firstByte: number | null = null;
    let usage: Usage | null = null;

    for await (const event of options.provider.stream(request, signal)) {
      if (firstByte === null) firstByte = Date.now() - started;
      if (event.t === "usage") {
        usage = {
          tokensIn: event.tokensIn,
          tokensOut: event.tokensOut,
          cacheRead: event.cacheRead,
          cacheWrite: event.cacheWrite,
        };
      }
      if (event.t === "done") break;
    }

    ttfts.push(firstByte ?? 0);
    if (usage !== null) {
      const measured: Usage = usage;
      tokensIn += measured.tokensIn;
      cacheRead += measured.cacheRead;
      outputTokens += measured.tokensOut;
      costMicro += costMicroUsd(measured, options.provider.pricing);
    }
  }

  const totalInput = tokensIn + cacheRead;
  const costUsd = microToUsd(costMicro) / iterations;
  return {
    layout,
    requests: iterations,
    ttftP50Ms: percentile(ttfts, 50),
    ttftP95Ms: percentile(ttfts, 95),
    tokensIn,
    cacheReadTokens: cacheRead,
    outputTokens,
    hitRate: totalInput === 0 ? 0 : cacheRead / totalInput,
    costUsdPerRequest: costUsd,
    costPerMillionRequests: costUsd * 1_000_000,
  };
}

function harnessRequest(plan: CachePlan, options: BenchOptions, input: string): ChatRequest {
  return {
    model: options.model,
    system: plan.segments,
    messages: [{ role: "user", content: `# Request\n\n${input}` }],
    ...(plan.appPrefix.tools.length === 0 ? {} : { tools: plan.appPrefix.tools }),
    stream: true,
  };
}

/**
 * The layout a hand-rolled script produces: the volatile parts first, because
 * that is the natural order to write them in.
 */
function naiveRequest(plan: CachePlan, options: BenchOptions, input: string, iteration: number): ChatRequest {
  const volatile = `Current time: ${new Date(1_700_000_000_000 + iteration * 1000).toISOString()}\nRequest #${String(iteration)}`;
  return {
    model: options.model,
    system: [{ text: `${volatile}\n\n${plan.appPrefix.bytes}` }],
    messages: [{ role: "user", content: input }],
    ...(plan.appPrefix.tools.length === 0 ? {} : { tools: plan.appPrefix.tools }),
    stream: true,
  };
}

export function formatBenchReport(report: BenchReport): string {
  const lines: string[] = [];
  const source = report.simulated ? "simulated usage (mock provider)" : "measured usage (live provider)";
  lines.push(`${report.provider} · ${report.model} · ${String(report.iterations)} requests/layout · ${source}`);
  lines.push(`prefix ≈ ${String(report.prefixTokensEst)} tokens (estimated from characters)`);
  lines.push("");
  lines.push("  layout     ttft p50   ttft p95   hit rate   tokens in   cache read   cost/req      per 1M req");
  for (const row of report.rows) {
    lines.push(
      `  ${row.layout.padEnd(9)} ${`${String(row.ttftP50Ms)}ms`.padEnd(10)} ${`${String(row.ttftP95Ms)}ms`.padEnd(10)} ${`${(row.hitRate * 100).toFixed(0)}%`.padEnd(10)} ${String(row.tokensIn).padEnd(11)} ${String(row.cacheReadTokens).padEnd(12)} $${row.costUsdPerRequest.toFixed(6)}   $${row.costPerMillionRequests.toFixed(0)}`,
    );
  }
  lines.push("");
  const cheaper = report.deltaPct <= 0;
  lines.push(`  harness vs naive: ${cheaper ? "" : "+"}${report.deltaPct.toFixed(1)}% per request`);
  lines.push(
    `  cache read is ${report.cacheDiscountPct.toFixed(0)}% cheaper than fresh input here, and the saving`,
  );
  lines.push("  scales with the prefix: this measures the discount your provider actually gives.");
  if (report.simulated) {
    lines.push("");
    lines.push("  The mock provider simulates prefix caching: it charges the cached rate for the");
    lines.push("  longest common prefix with the previous request, above the provider's minimum.");
    lines.push("  Run `app-harness bench --live` for the same table against a real API.");
  }
  return lines.join("\n");
}

/** Prefix length in estimate-tokens, exposed so a report can explain the cost. */
export function prefixEstimate(plan: CachePlan): number {
  return estimateTokens(plan.appPrefix.bytes) + estimateTokens(JSON.stringify(plan.appPrefix.tools));
}
