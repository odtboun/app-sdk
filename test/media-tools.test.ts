import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineAppContext, loadAppContext } from "../src/context/appcontext.ts";
import { isHarnessError } from "../src/errors.ts";
import { createHarness } from "../src/loop/harness.ts";
import { directoryBlobStore, memoryBlobStore } from "../src/media/blobs.ts";
import { mockMediaProvider } from "../src/media/mock.ts";
import { encodePng } from "../src/media/png.ts";
import { artifactId } from "../src/media/tools.ts";
import { scriptedProvider } from "../src/providers/mock.ts";
import { sqliteStore } from "../src/store/sqlite.ts";
import type { Attachment, Provider, RunResult, Tool } from "../src/types.ts";

/**
 * Generation is a side effect, so it gets the side-effect treatment: a journaled
 * step, a reconcilable mode, an artifact on the result, and a cost in the metrics.
 *
 * The two tests that matter most here are the crash one (a resumed run must not
 * pay twice) and the budget one (media is money, not tokens).
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/media/leftspin", import.meta.url));
const RUNNER = fileURLToPath(new URL("./fixtures/media-runner.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const GENERATE_DECL = {
  name: "generate_image",
  description: "Generate an image from a text prompt. Returns an attachment you can show or feed back in.",
  schema: {
    type: "object",
    properties: { prompt: { type: "string", minLength: 1, description: "what to draw, in words" } },
    required: ["prompt"],
    additionalProperties: false,
  },
};
const SPEAK_DECL = {
  name: "speak",
  description: "Synthesise speech from text. Returns an audio attachment to play.",
  schema: {
    type: "object",
    properties: { text: { type: "string", minLength: 1, description: "what to say" } },
    required: ["text"],
    additionalProperties: false,
  },
};
const TRANSCRIBE_DECL = {
  name: "transcribe",
  description: "Transcribe an audio attachment to text. Returns the text and how long the audio was.",
  schema: {
    type: "object",
    properties: { attachment_id: { type: "string", description: "id of an audio attachment in this run" } },
    required: ["attachment_id"],
    additionalProperties: false,
  },
};

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "leftspin-media-"));
  return (async () => {
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function callsIn(path: string): number {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------

test("a declared media tool is bound to the media provider's handler", async () => {
  const context = await loadAppContext(FIXTURE);
  const media = mockMediaProvider();
  const harness = await createHarness({
    context,
    provider: scriptedProvider([{ text: "nothing to do" }]),
    media,
    tools: [],
  });

  // The declaration is a file; the handler came from `media`. If the two did not
  // agree the harness would have refused to construct at all.
  assert.ok(harness.context !== undefined);
  assert.deepEqual(
    harness.context.toolDecls.map((d) => d.name),
    ["generate_image"],
  );

  // Without a media provider the same context is a startup error, not a tool that
  // silently does nothing.
  await assert.rejects(
    createHarness({ context, provider: scriptedProvider([{ text: "x" }]), tools: [] }),
    (e: unknown) => isHarnessError(e) && e.code === "config_invalid" && /generate_image/.test(e.message),
  );
});

test("generation lands in artifacts, a media.generated event, the journal, and the cost", async () => {
  const media = mockMediaProvider();
  const blobs = memoryBlobStore();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "media app", tools: [GENERATE_DECL] }),
    provider: scriptedProvider([
      { toolCalls: [{ name: "generate_image", args: { prompt: "a watercolour cat" } }] },
      { text: "here is your cat" },
    ]),
    media,
    blobs,
    tools: [],
    limits: { maxSteps: 4 },
  });

  const result = await harness.run({ input: "draw me a cat", runId: "media-run" });

  assert.equal(result.status, "ok");
  assert.equal(result.artifacts.length, 1);
  const artifact = result.artifacts[0];
  assert.ok(artifact !== undefined);
  assert.equal(artifact.mime, "image/png");
  assert.equal(artifact.modality, "image");
  assert.equal(artifact.provider, "mock");
  assert.equal(artifact.costMicroUsd, 3_000);
  assert.ok((artifact.bytes ?? 0) > 100, "a real PNG has real length");
  assert.equal(media.calls, 1);

  // Invariant 4: every artifact carries provider, model and cost, and the cost
  // reaches usage records.
  const generated = result.events.filter((e) => e.t === "media.generated");
  assert.equal(generated.length, 1);
  assert.deepEqual(generated[0], {
    t: "media.generated",
    data: {
      id: artifact.id,
      modality: "image",
      mime: "image/png",
      provider: "mock",
      model: "mock-png-v1",
      costMicroUsd: 3_000,
      tool: "generate_image",
    },
  });

  // Total cost is llm + media, not one or the other.
  assert.ok(result.metrics.llmCostUsd > 0);
  assert.equal(result.metrics.mediaCostUsd, 0.003);
  assert.equal(
    Math.round((result.metrics.llmCostUsd + result.metrics.mediaCostUsd) * 1e6),
    Math.round(result.metrics.costUsd * 1e6),
  );

  // The bytes are in the blob store under the attachment id — never in an event,
  // never in a journal row, never in the prefix.
  const bytes = blobs.get(artifact.id) as Uint8Array | undefined;
  assert.ok(bytes !== undefined);
  assert.equal(bytes.length, artifact.bytes);

  // ...and the run replays from the journal with the same artifact and cost.
  const replayed = await harness.run({ input: "draw me a cat", runId: "media-run" });
  assert.deepEqual(replayed.artifacts, result.artifacts);
  assert.equal(replayed.metrics.mediaCostUsd, result.metrics.mediaCostUsd);
  assert.equal(media.calls, 1, "a finished run is replayed, not re-executed");
});

test("a resumed run replays the artifact id instead of generating (and paying) again", async () => {
  await withTempDir(async (dir) => {
    const callsPath = join(dir, "calls.txt");
    const blobDir = join(dir, "blobs");
    const child = spawnSync(
      process.execPath,
      [RUNNER, join(dir, "journal.db"), callsPath, blobDir, "after-artifact"],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 9, `the child should die inside the artifact write; stderr: ${child.stderr}`);
    assert.equal(callsIn(callsPath), 1, "one generation, then the process died");

    // What the crashed attempt left behind: a durable artifact and no result.
    const recorded = readdirSync(blobDir).filter((name) => name.endsWith(".meta.json.bin"));
    assert.equal(recorded.length, 1);
    const artifactFromDisk = decodeURIComponent(recorded[0] as string).replace(".meta.json.bin", "");
    assert.match(artifactFromDisk, /^att_[0-9a-f]{12}$/);

    // Resume in this process with its own media provider; the journal, not the
    // provider, has to supply the artifact.
    const media = mockMediaProvider();
    const counting: Provider = scriptedProvider([
      { toolCalls: [{ name: "generate_image", args: { prompt: "a watercolour cat" } }] },
      { text: "here it is" },
    ]);
    const tool: Tool[] = [];
    const harness = await createHarness({
      context: defineAppContext({ systemPrompt: "media crash test app", tools: [GENERATE_DECL] }),
      provider: counting,
      tools: tool,
      media: {
        ...media,
        async generateImage(req) {
          appendFileSync(callsPath, "generateImage\n");
          return await media.generateImage(req);
        },
      },
      blobs: directoryBlobStore(blobDir),
      store: sqliteStore({ path: join(dir, "journal.db") }),
      limits: { maxSteps: 4 },
    });

    const resumed: RunResult = await harness.run({ input: "draw me a cat", runId: "media-crash-child" });
    harness.close?.();

    assert.equal(resumed.status, "ok");
    assert.equal(callsIn(callsPath), 1, "the provider was not paid a second time");
    assert.equal(resumed.artifacts.length, 1, "the artifact came back from the journal");
    assert.equal(resumed.artifacts[0]?.id, artifactFromDisk);
    assert.equal(resumed.metrics.mediaCostUsd, 0.003);
  });
});

test("media cost counts against the run's money ceiling", async () => {
  const media = mockMediaProvider();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "media budget app", tools: [GENERATE_DECL] }),
    // The model would generate again on every turn; the budget has to stop it.
    provider: scriptedProvider([{ toolCalls: [{ name: "generate_image", args: { prompt: "a cat" } }] }]),
    media,
    tools: [],
    limits: { maxSteps: 6 },
  });

  const result = await harness.run({ input: "draw cats forever", budget: { maxCostUsd: 0.003 } });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "budget_exceeded");
  // 3,000 µ$ for the image plus a few hundred for the call that asked for it: the
  // point is that the image is what exhausted the ceiling.
  assert.ok(result.metrics.mediaCostUsd > 0);
  assert.equal(media.calls, 1);
});

test("transcribe carries a cost but produces no artifact", async () => {
  const media = mockMediaProvider();
  const memo: Attachment = {
    id: "att_memo",
    modality: "audio",
    mime: "audio/wav",
    name: "memo.wav",
    bytes: 16044,
    duration_ms: 10_000,
  };
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "transcription app", tools: [TRANSCRIBE_DECL] }),
    provider: scriptedProvider([
      { toolCalls: [{ name: "transcribe", args: { attachment_id: "att_memo" } }] },
      { text: "the transcript" },
    ]),
    media,
    tools: [],
    limits: { maxSteps: 4 },
  });

  const result = await harness.run({ input: "what does this memo say", attachments: [memo] });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.artifacts, [], "a transcript is text, not an artifact");
  // 6,000 µ$ per minute of audio, so ten seconds is 1,000 µ$.
  assert.equal(result.metrics.mediaCostUsd, 0.001);

  const generated = result.events.find((e) => e.t === "media.generated");
  assert.ok(generated !== undefined && generated.t === "media.generated");
  assert.equal(generated.data.modality, "audio");
  assert.equal(generated.data.id, "att_memo");
  assert.equal(generated.data.tool, "transcribe");

  const toolResult = result.events.find((e) => e.t === "tool.result" && e.ok);
  assert.ok(toolResult !== undefined);
  assert.match(JSON.stringify(toolResult), /mock transcript of memo\.wav/);
});

test("speak produces a WAV artifact with its own price unit", async () => {
  const media = mockMediaProvider();
  const harness = await createHarness({
    context: defineAppContext({ systemPrompt: "speech app", tools: [SPEAK_DECL] }),
    provider: scriptedProvider([
      { toolCalls: [{ name: "speak", args: { text: "boarding now" } }] },
      { text: "spoken" },
    ]),
    media,
    tools: [],
    limits: { maxSteps: 4 },
  });

  const result = await harness.run({ input: "say boarding now" });
  const artifact = result.artifacts[0];
  assert.ok(artifact !== undefined);
  assert.equal(artifact.modality, "audio");
  assert.equal(artifact.mime, "audio/wav");
  assert.equal(artifact.costMicroUsd, Math.round((12 / 1000) * 15_000));
  assert.equal(result.metrics.mediaCostUsd, artifact.costMicroUsd / 1_000_000);
});

test("the media tool's id is derived from the call, not from the provider", () => {
  const key = "a".repeat(64);
  assert.equal(artifactId(key), artifactId(key));
  assert.match(artifactId(key), /^att_[0-9a-f]{12}$/);
  assert.notEqual(artifactId(key), artifactId("b".repeat(64)));
});

// ---------------------------------------------------------------------------
// CLI: the attachment flags
// ---------------------------------------------------------------------------

function cli(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", LEFTSPIN_PROVIDER: "" },
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function prefixOf(stdout: string): string | undefined {
  return /prefix ([0-9a-f]{12})/.exec(stdout)?.[1];
}

test("the CLI attaches an image, reports it, and leaves the prefix alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "leftspin-cli-media-"));
  try {
    assert.equal(cli(["init"], dir).code, 0);
    const width = 6;
    const height = 5;
    const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 11) % 256);
    writeFileSync(join(dir, "receipt.png"), encodePng({ width, height, rgba }));

    const without = cli(["run", "hello"], dir);
    assert.equal(without.code, 0, without.stderr);
    const withImage = cli(["run", "what is on this receipt", "--image", "receipt.png"], dir);
    assert.equal(withImage.code, 0, withImage.stderr);

    // Invariant 1, through the CLI: the prefix is byte-identical either way.
    assert.ok(prefixOf(without.stdout) !== undefined);
    assert.equal(prefixOf(withImage.stdout), prefixOf(without.stdout));

    const described = cli(["describe", "--image", "receipt.png"], dir);
    assert.equal(described.code, 0, described.stderr);
    assert.match(described.stdout, /attached {2}1 \(receipt\.png image\/png\)/);
    assert.match(described.stdout, /media {5}openai: image audio \(video fails closed\)/);
    assert.match(described.stdout, /anthropic: image \(audio, video fails closed\)/);
    assert.match(described.stdout, /provider: mock: image video transcribe speech/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI refuses a file whose magic bytes contradict the flag", () => {
  const dir = mkdtempSync(join(tmpdir(), "leftspin-cli-media-"));
  try {
    assert.equal(cli(["init"], dir).code, 0);
    // A PNG renamed to .wav is still a PNG, and `--audio` must say so.
    writeFileSync(
      join(dir, "not-really.wav"),
      encodePng({ width: 2, height: 2, rgba: new Uint8Array(16) }),
    );
    const result = cli(["run", "hi", "--audio", "not-really.wav"], dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /media_invalid/);
    assert.match(result.stderr, /image\/png/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
