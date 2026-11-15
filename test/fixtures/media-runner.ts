/**
 * A run that dies *after* it paid for an image, before the step record.
 *
 * Not a test file (no `.test.ts`): `test/media-tools.test.ts` spawns this so the
 * crash is real — the process exits inside the blob write that records the
 * artifact, which is exactly the window between "the money moved" and "the
 * journal says so".
 *
 * argv: <journalPath> <callsPath> <blobDir> <after-artifact|none>
 */
import { appendFileSync } from "node:fs";

import { defineAppContext } from "../../src/context/appcontext.ts";
import { createHarness } from "../../src/loop/harness.ts";
import { directoryBlobStore } from "../../src/media/blobs.ts";
import { mockMediaProvider } from "../../src/media/mock.ts";
import { scriptedProvider } from "../../src/providers/mock.ts";
import { sqliteStore } from "../../src/store/sqlite.ts";
import type { BlobStore } from "../../src/types.ts";

const [journalPath, callsPath, blobDir, crashPoint] = process.argv.slice(2);
if (journalPath === undefined || callsPath === undefined || blobDir === undefined) {
  console.error("usage: media-runner.ts <journal> <calls> <blobDir> <after-artifact|none>");
  process.exit(2);
}

const runId = "media-crash-child";

/** Count the calls that cost money, across process boundaries. */
const mock = mockMediaProvider();
const generateImage = mock.generateImage.bind(mock);
const media = {
  ...mock,
  async generateImage(req: Parameters<typeof generateImage>[0]) {
    appendFileSync(callsPath as string, "generateImage\n");
    return await generateImage(req);
  },
};

/** A blob store that dies once the artifact is durable. */
const files = directoryBlobStore(blobDir as string);
const blobs: BlobStore = {
  get: (id) => files.get(id),
  put: async (id, data) => {
    await files.put?.(id, data);
    if (crashPoint === "after-artifact" && id.endsWith(".meta.json")) {
      // Dead after the artifact, before the step record.
      process.exit(9);
    }
  },
};

const harness = await createHarness({
  context: defineAppContext({
    systemPrompt: "media crash test app: generate an image exactly once",
    tools: [
      {
        name: "generate_image",
        description: "Generate an image from a text prompt. Returns an attachment you can show or feed back in.",
        schema: {
          type: "object",
          properties: { prompt: { type: "string", minLength: 1, description: "what to draw, in words" } },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
    ],
  }),
  provider: scriptedProvider([
    { toolCalls: [{ name: "generate_image", args: { prompt: "a watercolour cat" } }] },
    { text: "here it is" },
  ]),
  tools: [],
  media,
  blobs,
  store: sqliteStore({ path: journalPath }),
  limits: { maxSteps: 4 },
});

const result = await harness.run({ input: "draw me a cat", runId });
console.log(JSON.stringify({ status: result.status, artifacts: result.artifacts.map((a) => a.id) }));
