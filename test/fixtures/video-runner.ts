/**
 * A run that dies *after* the video description is durable, before the step record.
 *
 * Not a test file (no `.test.ts`): `test/video.test.ts` spawns this so the crash is
 * real. The death happens inside `putResult` for the `video.describe` row — the
 * exact window between "the money moved" and "the run says so" — which is what a
 * resumed run has to survive without buying the description twice.
 *
 * argv: <journalPath> <callsPath> <after-describe|none>
 */
import { appendFileSync } from "node:fs";

import { defineAppContext } from "../../src/context/appcontext.ts";
import { createHarness } from "../../src/loop/harness.ts";
import { mockMediaProvider } from "../../src/media/mock.ts";
import { scriptedProvider } from "../../src/providers/mock.ts";
import { sqliteStore } from "../../src/store/sqlite.ts";
import type { Attachment, Provider, Store } from "../../src/types.ts";

const [journalPath, callsPath, crashPoint] = process.argv.slice(2);
if (journalPath === undefined || callsPath === undefined) {
  console.error("usage: video-runner.ts <journal> <calls> <after-describe|none>");
  process.exit(2);
}

export const RUN_ID = "video-crash-child";

export const VIDEO: Attachment = {
  id: "att_video1",
  modality: "video",
  mime: "video/mp4",
  name: "clip.mp4",
  bytes: 240_000,
  width: 640,
  height: 360,
  duration_ms: 3000,
};

/** A text provider that does not take a clip: the media provider has to describe it. */
const textOnly: Provider = {
  ...scriptedProvider([{ text: "described" }]),
  media: { image: true, audio: true, video: false },
};

/** Count the paid calls across a process boundary. */
const mock = mockMediaProvider();
const media = {
  ...mock,
  async understandVideo(req: Parameters<typeof mock.understandVideo>[0]) {
    appendFileSync(callsPath as string, `understandVideo ${req.attachment.id}\n`);
    return await mock.understandVideo(req);
  },
};

const sqlite = sqliteStore({ path: journalPath });
/** A journal that dies once the description is committed. */
const store: Store = {
  ...sqlite,
  async putResult(result) {
    await sqlite.putResult(result);
    if (crashPoint === "after-describe" && result.tool === "video.describe") {
      // Dead after the description is durable, before the run is finished.
      process.exit(9);
    }
  },
};

const harness = await createHarness({
  context: defineAppContext({ systemPrompt: "video crash test app: describe a clip exactly once" }),
  provider: textOnly,
  tools: [],
  media,
  store,
  limits: { maxSteps: 4 },
});

const result = await harness.run({ input: "what happens in this clip", attachments: [VIDEO], runId: RUN_ID });
harness.close?.();
console.log(JSON.stringify({ status: result.status, mediaCostUsd: result.metrics.mediaCostUsd }));
