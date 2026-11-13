/**
 * A run that dies mid-flight, on purpose.
 *
 * Not a test file (no `.test.ts`): it is spawned by `test/crash.test.ts` so the
 * crash is a real one — the process exits inside a tool, with no chance to flush
 * anything the journal did not already commit.
 *
 * argv: <journalPath> <counterPath> <before|after> <idempotent|reconcilable|unreconcilable>
 */
import { appendFileSync, readFileSync } from "node:fs";

import { defineAppContext } from "../../src/context/appcontext.ts";
import { createHarness } from "../../src/loop/harness.ts";
import { scriptedProvider } from "../../src/providers/mock.ts";
import { sqliteStore } from "../../src/store/sqlite.ts";
import type { Tool, ToolMode } from "../../src/types.ts";

const [journalPath, counterPath, crashPoint, modeArg] = process.argv.slice(2);
if (journalPath === undefined || counterPath === undefined || crashPoint === undefined) {
  console.error("usage: crash-runner.ts <journal> <counter> <before|after> <mode>");
  process.exit(2);
}

const mode = (modeArg ?? "idempotent") as ToolMode;
const runId = "crash-child";

function count(): number {
  try {
    return readFileSync(counterPath as string, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

const tool: Tool = {
  name: "charge",
  description: "Moves money. The effect that must not happen twice.",
  mode,
  schema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"], additionalProperties: false },
  async run() {
    if (crashPoint === "before") {
      // Dead after the intent is committed, before the effect.
      process.exit(9);
    }
    appendFileSync(counterPath as string, `effect ${String(count() + 1)}\n`);
    if (crashPoint === "after") {
      // Dead after the effect, before the result is committed.
      process.exit(9);
    }
    return { charged: true };
  },
  ...(mode === "reconcilable"
    ? {
        reconcile: async () => (count() > 0 ? { charged: true, reconciledFrom: count() } : undefined),
      }
    : {}),
};

const harness = await createHarness({
  context: defineAppContext({ systemPrompt: "crash test app: move money exactly once" }),
  provider: scriptedProvider([
    { toolCalls: [{ name: "charge", args: { amount: 10 } }] },
    { text: "done" },
  ]),
  store: sqliteStore({ path: journalPath }),
  tools: [tool],
  limits: { maxSteps: 4 },
});

const result = await harness.run({ input: "charge 10", runId });
console.log(JSON.stringify({ status: result.status, reason: result.reason, output: result.output, effects: count() }));
