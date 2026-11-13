import { readFile } from "node:fs/promises";

import { HarnessError } from "../errors.ts";
import type { Event, Harness, RunResult, Shape } from "../types.ts";

/**
 * Evals live beside the prompt they test (`evals/<name>.jsonl`), because a
 * golden set that lives in a spreadsheet rots silently and a bandit with no
 * guardrail poisons quality.
 *
 * A case is one JSON object per line; assertions are declarative so the runner
 * stays dumb and the expectations stay reviewable in a diff.
 */

export interface EvalExpect {
  /** Every string must appear in the final output text. */
  text_contains?: string[];
  /** The final output text must match this regular expression. */
  text_matches?: string;
  /** Deep-subset match against the parsed JSON output. */
  json?: Record<string, unknown>;
  /** One or more tool names that must have been called. */
  tool_called?: string | string[];
  /** No tool may have returned an error. */
  no_tool_error?: boolean;
  /** Upper bound on this case's cost, in USD. */
  max_cost_usd?: number;
  /** Expected terminal status. Default "ok". */
  status?: "ok" | "error" | "aborted";
  /** Only meaningful with status "error". */
  reason?: string;
}

export interface EvalCase {
  input: string | Record<string, unknown>;
  expect: EvalExpect;
  tags: string[];
  /** Optional per-case overrides. */
  shape?: Shape;
  playbooks?: string[];
  user?: { id: string; profile?: Record<string, unknown>; memory?: string };
}

export interface EvalCaseResult {
  index: number;
  label: string;
  ok: boolean;
  failures: string[];
  tags: string[];
  status: string;
  reason?: string;
  latencyMs: number;
  costUsd: number;
  output: unknown;
}

export interface TagStats {
  tag: string;
  total: number;
  passed: number;
  passRate: number;
  p50Ms: number;
  p95Ms: number;
  costPerRunUsd: number;
}

export interface EvalReport {
  file: string;
  total: number;
  passed: number;
  passRate: number;
  p50Ms: number;
  p95Ms: number;
  costPerRunUsd: number;
  byTag: TagStats[];
  cases: EvalCaseResult[];
}

export async function loadEvalCases(path: string): Promise<EvalCase[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    throw new HarnessError("config_invalid", `cannot read evals at ${path}: ${(e as Error).message}`, { path }, { cause: e });
  }

  const cases: EvalCase[] = [];
  raw.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (e) {
      throw new HarnessError("config_invalid", `${path}:${String(i + 1)}: invalid JSON — ${(e as Error).message}`, {
        path,
        line: i + 1,
      });
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new HarnessError("config_invalid", `${path}:${String(i + 1)}: a case must be an object`, { path, line: i + 1 });
    }
    const record = parsed as Record<string, unknown>;
    if (record["input"] === undefined) {
      throw new HarnessError("config_invalid", `${path}:${String(i + 1)}: missing 'input'`, { path, line: i + 1 });
    }
    const expect = (record["expect"] ?? {}) as EvalExpect;
    const tags = Array.isArray(record["tags"]) ? (record["tags"] as unknown[]).map(String) : [];
    cases.push({
      input: record["input"] as EvalCase["input"],
      expect,
      tags,
      ...(record["shape"] === undefined ? {} : { shape: record["shape"] as Shape }),
      ...(Array.isArray(record["playbooks"]) ? { playbooks: record["playbooks"] as string[] } : {}),
      ...(record["user"] === undefined ? {} : { user: record["user"] as EvalCase["user"] }),
    });
  });

  if (cases.length === 0) {
    throw new HarnessError("config_invalid", `${path}: no cases found`, { path });
  }
  return cases;
}

export async function runEvals(
  harness: Harness,
  cases: EvalCase[],
  options: { file?: string; signal?: AbortSignal; onCase?: (result: EvalCaseResult) => void } = {},
): Promise<EvalReport> {
  const results: EvalCaseResult[] = [];

  for (let index = 0; index < cases.length; index += 1) {
    const testCase = cases[index] as EvalCase;
    const started = Date.now();
    // A failed run is data, not an exception: the assertion decides.
    const result: RunResult = await harness.run(
      {
        input: testCase.input,
        ...(testCase.shape === undefined ? {} : { shape: testCase.shape }),
        ...(testCase.playbooks === undefined ? {} : { playbooks: testCase.playbooks }),
        ...(testCase.user === undefined ? {} : { user: testCase.user }),
      },
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const latencyMs = Date.now() - started;

    const caseResult: EvalCaseResult = {
      index,
      label: typeof testCase.input === "string" ? testCase.input.slice(0, 60) : JSON.stringify(testCase.input).slice(0, 60),
      ok: false,
      failures: check(testCase.expect, result),
      tags: testCase.tags,
      status: result.status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      latencyMs,
      costUsd: result.metrics.costUsd,
      output: result.output,
    };
    caseResult.ok = caseResult.failures.length === 0;
    results.push(caseResult);
    options.onCase?.(caseResult);
  }

  return aggregate(results, options.file ?? "<inline>");
}

export function check(expect: EvalExpect, result: RunResult): string[] {
  const failures: string[] = [];
  const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? "");
  const wantedStatus = expect.status ?? "ok";

  if (result.status !== wantedStatus) {
    failures.push(`status ${result.status}${result.reason === undefined ? "" : ` (${result.reason})`}, expected ${wantedStatus}`);
  }
  if (expect.reason !== undefined && result.reason !== expect.reason) {
    failures.push(`reason ${String(result.reason)}, expected ${expect.reason}`);
  }

  for (const needle of expect.text_contains ?? []) {
    if (!text.includes(needle)) failures.push(`output missing ${JSON.stringify(needle)}`);
  }

  if (expect.text_matches !== undefined) {
    let re: RegExp;
    try {
      re = new RegExp(expect.text_matches);
    } catch {
      failures.push(`invalid regex in expectation: ${expect.text_matches}`);
      re = /$^/;
    }
    if (!re.test(text)) failures.push(`output does not match /${expect.text_matches}/`);
  }

  if (expect.json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      failures.push("output is not valid JSON");
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const missing = subsetMismatches(expect.json, parsed, "$");
      failures.push(...missing);
    }
  }

  if (expect.tool_called !== undefined) {
    const wanted = Array.isArray(expect.tool_called) ? expect.tool_called : [expect.tool_called];
    const called = calledTools(result.events);
    for (const name of wanted) {
      if (!called.includes(name)) failures.push(`tool ${name} was not called (called: ${called.join(", ") || "none"})`);
    }
  }

  if (expect.no_tool_error === true) {
    const failed = result.events.filter((e) => e.t === "tool.result" && !e.ok);
    if (failed.length > 0) {
      const detail = failed.map((e) => (e.t === "tool.result" ? (e.error ?? "error") : "")).join("; ");
      failures.push(`tool error: ${detail}`);
    }
  }

  if (expect.max_cost_usd !== undefined && result.metrics.costUsd > expect.max_cost_usd) {
    failures.push(`cost $${result.metrics.costUsd.toFixed(6)} exceeds $${String(expect.max_cost_usd)}`);
  }

  return failures;
}

function calledTools(events: Event[]): string[] {
  return events.filter((e) => e.t === "tool.call").map((e) => (e.t === "tool.call" ? e.name : ""));
}

function subsetMismatches(expected: unknown, actual: unknown, path: string): string[] {
  if (expected === null || typeof expected !== "object") {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      return [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
    }
    return [];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected an array`];
    if (expected.length > actual.length) return [`${path}: expected at least ${String(expected.length)} items`];
    return expected.flatMap((item, i) => subsetMismatches(item, actual[i], `${path}[${String(i)}]`));
  }
  if (actual === null || typeof actual !== "object") return [`${path}: expected an object`];
  const record = actual as Record<string, unknown>;
  return Object.entries(expected as Record<string, unknown>).flatMap(([key, value]) =>
    subsetMismatches(value, record[key], `${path}.${key}`),
  );
}

export function aggregate(results: EvalCaseResult[], file: string): EvalReport {
  const total = results.length;
  const passed = results.filter((r) => r.ok).length;
  const latencies = results.map((r) => r.latencyMs);
  const cost = results.reduce((n, r) => n + r.costUsd, 0);

  const tags = new Map<string, EvalCaseResult[]>();
  for (const result of results) {
    // An untagged case is its own bucket, so it is never silently omitted.
    const list = result.tags.length === 0 ? ["(untagged)"] : result.tags;
    for (const tag of list) {
      const bucket = tags.get(tag) ?? [];
      bucket.push(result);
      tags.set(tag, bucket);
    }
  }

  return {
    file,
    total,
    passed,
    passRate: total === 0 ? 0 : passed / total,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    costPerRunUsd: total === 0 ? 0 : cost / total,
    byTag: [...tags.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tag, bucket]) => ({
        tag,
        total: bucket.length,
        passed: bucket.filter((r) => r.ok).length,
        passRate: bucket.filter((r) => r.ok).length / bucket.length,
        p50Ms: percentile(bucket.map((r) => r.latencyMs), 50),
        p95Ms: percentile(bucket.map((r) => r.latencyMs), 95),
        costPerRunUsd: bucket.reduce((n, r) => n + r.costUsd, 0) / bucket.length,
      })),
    cases: results,
  };
}

/** Nearest-rank percentile: no interpolation, so a p95 is always a real sample. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0;
}

export function formatEvalReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`${report.file}: ${String(report.passed)}/${String(report.total)} passed (${(report.passRate * 100).toFixed(0)}%)`);
  lines.push(`  p50 ${String(report.p50Ms)}ms · p95 ${String(report.p95Ms)}ms · $${report.costPerRunUsd.toFixed(6)}/run`);
  lines.push("");
  lines.push("  tag                 pass    p50     p95     cost/run");
  for (const tag of report.byTag) {
    lines.push(
      `  ${tag.tag.padEnd(18)} ${`${String(tag.passed)}/${String(tag.total)}`.padEnd(7)} ${`${String(tag.p50Ms)}ms`.padEnd(7)} ${`${String(tag.p95Ms)}ms`.padEnd(7)} $${tag.costPerRunUsd.toFixed(6)}`,
    );
  }

  const failures = report.cases.filter((c) => !c.ok);
  if (failures.length > 0) {
    lines.push("");
    lines.push("  failures:");
    for (const failure of failures) {
      lines.push(`  #${String(failure.index)} ${failure.label}`);
      for (const reason of failure.failures) lines.push(`      - ${reason}`);
    }
  }

  return lines.join("\n");
}
