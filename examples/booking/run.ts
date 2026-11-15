/**
 * The whole integration, in one file.
 *
 *   node examples/booking/run.ts "find flights from Istanbul to Lisbon"
 *
 * With no API key it runs on the mock provider: a real tool round through the
 * real loop, a journal on disk, and a metrics line. That is the point — the
 * first run should not need an account, a network call or a config file.
 */
import { fileURLToPath } from "node:url";

import { createHarness, mockMediaProvider, mockProvider, openAICompatibleProvider, sqliteStore } from "../../src/index.ts";
import config from "./leftspin.config.ts";

const contextDir = fileURLToPath(new URL("./leftspin", import.meta.url));
const journalPath = fileURLToPath(new URL("./leftspin/data/journal.db", import.meta.url));
const apiKey = process.env.OPENAI_API_KEY;

const harness = await createHarness({
  context: contextDir,
  // Swap this one line for `anthropicProvider({ apiKey })` and nothing else moves.
  provider: apiKey === undefined ? mockProvider() : openAICompatibleProvider({ apiKey }),
  // Generation, transcription and speech. The handlers are registered for the
  // media tools this context declares in `leftspin/tools/*.yaml`, because a
  // declaration is a file and the handler is code.
  media: mockMediaProvider(),
  tools: config.tools,
  store: sqliteStore({ path: journalPath }),
});

const input = process.argv.slice(2).join(" ") || "find flights from Istanbul to Lisbon";
const result = await harness.run(
  { input, user: { id: "demo-user", profile: { home_city: "Istanbul" } } },
  { onEvent: (event) => event.t === "text.delta" && process.stdout.write(event.text) },
);
harness.close?.();

const { metrics } = result;
const totalIn = metrics.tokensIn + metrics.cacheReadTokens;
const hit = totalIn === 0 ? 0 : (metrics.cacheReadTokens / totalIn) * 100;
process.stdout.write(
  [
    "",
    "",
    `run ${result.runId.slice(0, 8)} → ${result.status}`,
    `  ttft ${metrics.ttftMs === null ? "-" : `${String(metrics.ttftMs)}ms`} · ${String(metrics.steps)} step(s) · in ${String(totalIn)} tok (${String(metrics.cacheReadTokens)} cached, ${hit.toFixed(0)}% hit) · out ${String(metrics.tokensOut)}`,
    `  cost $${metrics.costUsd.toFixed(6)}${metrics.mediaCostUsd > 0 ? ` (media $${metrics.mediaCostUsd.toFixed(6)})` : ""} · prefix ${metrics.appPrefixHash.slice(0, 12)}`,
    "",
  ].join("\n"),
);
