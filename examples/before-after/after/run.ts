/**
 * The same feature, on the SDK.
 *
 * Submit and return: the vendor job is journalled, so this process can exit. A
 * second harness — a new process, in the real deployment — reads the same journal
 * and continues the job without submitting it again or paying twice.
 *
 *   node examples/before-after/after/run.ts              # submit, "close the app", resume
 *   node examples/before-after/after/run.ts --resume <id> # collect a job submitted earlier
 *
 * With no API key anywhere: the vendor is local, and the loop's provider is the
 * mock. Nothing here needs an account.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHarness, mockProvider, sqliteStore } from "../../../src/index.ts";
import type { ModelBinding } from "../../../src/media/bindings.ts";
import {
  delayMs,
  model,
  priceMicrosPerUnit,
  prompt,
  providerKey,
  providerUrl,
} from "../config.ts";
import { startProvider } from "../provider.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

// The binding reads its key from the environment, like every other binding: the
// key is never in the file.
process.env.BEFORE_AFTER_PROVIDER_KEY ??= providerKey;

/** One row: the vendor, the model, the unit it bills in, and its price. */
const binding: ModelBinding = {
  capability: "video",
  provider: "acme",
  model,
  endpoint: `${providerUrl}/queue`,
  transport: "queue",
  auth: { header: "authorization", scheme: "Key", env: "BEFORE_AFTER_PROVIDER_KEY" },
  fields: { prompt: "prompt", duration: "duration" },
  result_paths: ["video.url"],
  unit: "job",
  price_micros_per_unit: priceMicrosPerUnit,
} as ModelBinding;

/** `invoke` is optional on the interface; this build always has it. */
function invokeOf(h: Awaited<ReturnType<typeof openHarness>>) {
  const invoke = h.invoke;
  if (invoke === undefined) throw new Error("this build of the SDK has no media invoke");
  return invoke.bind(h);
}

/** A new harness over the same journal — what a second process does. */
async function openHarness() {
  return createHarness({
    context: join(here, "leftspin"),
    provider: mockProvider(),
    store: sqliteStore({ path: join(here, "leftspin", "data", "journal.db") }),
    mediaBindings: [binding],
    poll: { intervalMs: 1_000, maxWaitMs: delayMs + 60_000 },
  });
}

const resumeIndex = process.argv.indexOf("--resume");
const resumeId = resumeIndex === -1 ? undefined : process.argv[resumeIndex + 1];

// The vendor lives in its own process in a real deployment; here it is one call,
// unless we are resuming against a vendor that is already up.
const vendor = resumeId === undefined ? await startProvider() : null;

try {
  const runId = resumeId ?? `vid_${Date.now().toString(36)}`;
  const startedAt = Date.now();

  if (resumeId === undefined) {
    const first = await openHarness();
    const submitted = await invokeOf(first)("video", {
      prompt,
      params: { duration: 5 },
      wait: false,
      runId,
    });

    process.stdout.write(
      [
        `submitted  run ${runId} · status ${String(submitted.status)}`,
        `job        ${submitted.job?.statusUrl ?? "(no handle)"}`,
        `cost       $${((submitted.costMicros ?? 0) / 1_000_000).toFixed(4)} committed, not yet charged twice`,
        "",
        "the app closes here. nothing is holding a socket open.",
        "",
      ].join("\n"),
    );

    // The process that submitted is gone. A fresh harness, the same journal.
    first.close?.();
  }

  const second = await openHarness();
  const pendingBefore = await second.pending?.();
  process.stdout.write(
    `resuming   ${String(pendingBefore?.length ?? 0)} job(s) pending in the journal · runStatus ${String(
      (await second.runStatus?.(runId))?.status ?? "unknown",
    )}\n`,
  );

  const done = await invokeOf(second)("video", {
    prompt,
    params: { duration: 5 },
    runId,
  });

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const stored = done.artifactId === undefined ? undefined : await second.blob?.(done.artifactId);
  const bytes =
    stored ?? (done.url === undefined ? undefined : new Uint8Array(await (await fetch(done.url)).arrayBuffer()));
  if (bytes !== undefined) await writeFile(join(here, "out.mp4"), bytes);

  process.stdout.write(
    [
      `collected  status ${done.status ?? "ok"} · ${elapsed}s wall clock`,
      `artifact   ${done.url ?? "(no url)"}`,
      `saved      ${bytes === undefined ? "(no bytes)" : `${bytes.byteLength} bytes → examples/before-after/after/out.mp4`}`,
      `charged    $${((done.costMicros ?? 0) / 1_000_000).toFixed(4)} · ${String(done.unit)} × ${String(done.quantity)}`,
      `still pending: ${String((await second.pending?.())?.length ?? 0)}`,
      "",
    ].join("\n"),
  );
  second.close?.();
} finally {
  await vendor?.close();
}
