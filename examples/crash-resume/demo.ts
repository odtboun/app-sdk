/**
 * The durability demo: a crash between intent and effect, and one effect afterwards.
 *
 *   node demo.ts crash      # runs, the tool charges the card, then SIGKILLs itself
 *   node demo.ts resume     # same runId: reconcile first, so nobody is charged twice
 *   node demo.ts report     # what the journal and the "card processor" actually say
 *
 * Why this file exists: `test/crash.test.ts` is the proof for us, and it is the one
 * claim a buyer cannot take on faith. This is the same thing a human can watch.
 *
 * The window demonstrated is the dangerous one: the journal holds the *intent* (tool,
 * args, idempotency key), the effect happened at the payment provider, and the process
 * died before the *result* was written. On resume the harness sees an intent with no
 * result, asks `reconcile(key)` before doing anything, and finds the charge.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHarness, scriptedProvider, sqliteStore } from "../../src/index.ts";
import type { Tool } from "../../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "data");
const effectsFile = join(dataDir, "effects.log");
const lastRunFile = join(dataDir, "last-run.txt");
mkdirSync(dataDir, { recursive: true });

const mode = process.argv[2] ?? "crash";

interface Charge {
  key: string;
  amount: number;
}

/** The card processor. A file stands in for the vendor's API. */
function charges(): Charge[] {
  if (!existsSync(effectsFile)) return [];
  return readFileSync(effectsFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Charge);
}

const charge: Tool = {
  name: "charge_card",
  mode: "reconcilable",
  async run(args, ctx) {
    const { amount } = args as { amount: number };
    // The money moves here. In a real tool this is
    // `fetch(vendor, { headers: { "idempotency-key": ctx.idempotencyKey } })`.
    appendFileSync(effectsFile, `${JSON.stringify({ key: ctx.idempotencyKey, amount })}\n`);
    console.log(`  [tool] charged ${String(amount)} (key ${ctx.idempotencyKey.slice(0, 12)}…)`);

    if (mode === "crash") {
      console.log("  [demo] SIGKILL now — before the tool's result reaches the journal");
      process.kill(process.pid, "SIGKILL");
    }
    return { charged: true, key: ctx.idempotencyKey };
  },
  /**
   * Look the effect up by key instead of doing it again. This is what makes a
   * `reconcilable` tool safe across a crash: the harness calls it before re-running.
   */
  async reconcile(idempotencyKey: string) {
    const found = charges().find((c) => c.key === idempotencyKey);
    if (found === undefined) {
      console.log("  [reconcile] no charge for that key — the tool may run again");
      return undefined;
    }
    console.log("  [reconcile] the charge already exists — replaying it, not repeating it");
    return { charged: true, key: idempotencyKey, reconciled: true };
  },
};

const provider =
  mode === "crash"
    ? // Deterministic: call the tool once, then answer.
      scriptedProvider([{ toolCalls: [{ name: "charge_card", args: { amount: 42 } }] }, { text: "Charged." }])
    : // On resume the journal replays step 0, so the only answer needed is the final one.
      scriptedProvider([{ text: "Charged." }]);

if (mode === "report") {
  const rows = charges();
  console.log(`journal   ${join(dataDir, "journal.db")}`);
  console.log(`charges   ${String(rows.length)}`);
  for (const row of rows) console.log(`  - ${String(row.amount)} on key ${row.key.slice(0, 12)}…`);
  const runId = existsSync(lastRunFile) ? readFileSync(lastRunFile, "utf8").trim() : "?";
  console.log(
    `verdict   ${rows.length === 1 ? "exactly one charge — the crash did not double-bill" : `WRONG: ${String(rows.length)} charges`} (run ${runId.slice(0, 8)})`,
  );
  process.exit(rows.length === 1 ? 0 : 1);
}

const harness = await createHarness({
  context: join(here, "leftspin"),
  provider,
  tools: [charge],
  store: sqliteStore({ path: join(dataDir, "journal.db") }),
});

if (mode === "resume") {
  if (!existsSync(lastRunFile)) {
    console.error("nothing to resume: run `node demo.ts crash` first");
    process.exit(1);
  }
  const runId = readFileSync(lastRunFile, "utf8").trim();
  console.log(`resume    run ${runId.slice(0, 8)}`);
  const result = await harness.run({ input: "buy the kettle", runId });
  console.log(
    `result    ${result.status} · ${String(result.metrics.steps)} step(s) · $${result.metrics.costUsd.toFixed(6)}`,
  );
  console.log(`replayed  ${String(result.events.filter((e) => e.t === "tool.result").length)} tool result(s) from the journal`);
  process.exit(0);
}

// `crash`: a fresh run that dies inside the tool.
writeFileSync(effectsFile, "");
const runId = crypto.randomUUID();
writeFileSync(lastRunFile, runId);
console.log(`start     run ${runId.slice(0, 8)}`);
await harness.run({ input: "buy the kettle", runId });
console.log("  [demo] the run finished — it was supposed to crash");
