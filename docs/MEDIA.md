# Media: image, audio and video across the harness boundary

Normative. Both sides implement this document: `leftspin-harness` (TypeScript) and the runtime
(`mobile-agent-backend`, see `docs/HARNESS_RUNTIME_CONTRACT.md` §2.6). Field names and JSON shapes here are
the contract; anything marked **not in v1** is deliberately absent, not forgotten.

---

## 1. The one rule that makes media fit

**Bytes never enter the prefix.** The app prefix is byte-stable across users; an image, a clip or a
recording is unique per request. Put media in the system prompt and the prefix cache never hits again and
the whole cost argument dies with it.

So media is handled in exactly two places:

| Where | What goes there |
|---|---|
| **Tail** (uncached, per request) | one line per attachment: name + canonical JSON of its metadata |
| **Provider-native field** | the bytes themselves — image blocks, audio parts, frame lists |

The prefix — system prompt, tool schemas, policy, examples — is untouched by media. That is a test, not a
convention: *an attachment must not change `appPrefixHash`*.

## 2. Attachment

The unit of media is an **attachment**: a reference plus metadata. The bytes live in the blob store (the
runtime) or on the caller's disk (the harness); the journal stores the reference, never the bytes.

```json
{
  "id": "att_7f3c1e9a",
  "modality": "image",
  "mime": "image/jpeg",
  "name": "receipt.jpg",
  "bytes": 48213,
  "width": 1024,
  "height": 768,
  "duration_ms": null,
  "url": null
}
```

| Field | Required | Notes |
|---|---|---|
| `id` | yes | Stable reference (runtime artifact id, content hash, or opaque key). What the journal keeps. |
| `modality` | yes | `"image" \| "audio" \| "video"` |
| `mime` | yes | Allowlist per modality, see §7 |
| `name` | no | Shown to the model in the tail block |
| `bytes` | no | Size in bytes |
| `width`/`height` | image, video | Pixels |
| `duration_ms` | audio, video | Milliseconds |
| `url` | no | Set when the media is already fetchable; adapters may send a URL instead of inline bytes |

Bytes cross a network boundary **only** in an upload body, base64-encoded, never inside an attachment:

```json
POST /v1/attachments
{ "data": "<base64>", "mime": "image/jpeg", "modality": "image", "name": "receipt.jpg" }
→ 201 { "attachment": { …see above… }, "url": "https://…" }
```

## 3. Message content parts

A message is text, or text plus attachment references:

```json
{ "type": "text", "text": "what is wrong with this receipt" }
{ "type": "attachment", "ref": "att_7f3c1e9a" }
```

Adapters resolve `ref` → attachment → provider-native part. A `ref` with no attachment in the request is
`media_invalid` and fails before the provider call.

## 4. Tail block (exact)

One block per attachment, **after** the request, so a long attachment never pushes the instructions out
of a truncation window:

```
# Request

what is wrong with this receipt

# Attachment: receipt.jpg

{"bytes":48213,"height":768,"id":"att_7f3c1e9a","mime":"image/jpeg","modality":"image","width":1024}
```

Canonical JSON (sorted keys, no whitespace). `name` falls back to the id when absent. The same block is
what makes a *text-only* provider usable: the model can reason about the attachment's existence and
metadata even when it cannot see the pixels — and it is what a resumed or replayed run shows.

## 5. Capabilities — what each side actually supports

A capability is either **native** (the provider takes this modality on the wire), **via hook** (a supplied
function converts it), or **fails closed** (typed error before any spend). Never silently dropped.

| Text provider | image in | audio in | video in | image out | video out | audio out |
|---|---|---|---|---|---|---|
| `openai` (chat completions) | native — `image_url` part | native — `input_audio` part (audio-capable models only) | **fails closed** | tool | tool | tool |
| `anthropic` | native — `image` block (base64 or url) | **fails closed** | **fails closed** | tool | tool | tool |
| `mock` | sees name + metadata | sees name + metadata | sees name + metadata | real PNG | real GIF | real WAV |

"fails closed" means `HarnessError("media_unsupported")` with the modality and provider named in the
message, raised before the request is sent. It is never a downgrade to text-only.

### Video in: three routes, and Fal is the one that actually does it

No **chat** provider in scope accepts video — that part is true, and it is why video needs its own route.
Fal does accept video, in two different shapes, and both are in v1:

| Fal capability | Endpoint (model id from config, never hardcoded) | Shape |
|---|---|---|
| **video understanding** (video → text) | `fal-ai/video-understanding` (input `{video_url, prompt}` → `{output}`), or `fal-ai/marlin` (`{scene, events, text}`) | job call, per second |
| **video to video** (video → video) | `fal-ai/kling-video/…/video-to-video/{edit,reference}`, `fal-ai/wan/…/video-to-video`, `fal-ai/ltx-2-19b/video-to-video` — all require `{prompt, video_url}` | job call, per second |

So a video attachment is resolved by trying, in order:

1. **`frameExtractor` hook** — a caller-supplied `(attachment) => Attachment[]`. Cheapest, keeps the
   provider in the text path, and the caller's pipeline owns decoding.
2. **`mediaProvider.understandVideo`** — one journaled call that returns a text description, which goes
   into the user turn (`# Video: <name>` + the description). This is the default when a media provider
   with `videoUnderstanding` is configured.
3. **fail closed** — `media_unsupported`, naming both routes in the message.

Whichever route runs, the video keeps its tail block, the bytes never enter the prefix, and the run
records which route produced the text.

**Fal needs a reachable URL.** Both Fal shapes take `video_url`, not inline bytes: an attachment must
carry `url` (the runtime serves artifacts at `public_base_url`), or the call is `media_invalid` before any
spend. That is a deployment fact, not a limitation to discover later.

## 6. Media provider (generation, transcription, speech, video)

Text providers answer text. Binary in *or* out beyond images/audio is a separate provider class, called
from a **tool** (in the harness) or a **workflow step** (in the runtime), so it inherits durability and
exactly-once accounting.

```ts
export interface MediaCapabilities {
  image: boolean;
  video: boolean;
  /** video -> text. The route that lets a chat workflow understand a clip. */
  videoUnderstanding: boolean;
  transcribe: boolean;
  speech: boolean;
}

export interface MediaProvider {
  readonly name: string;
  readonly capabilities: MediaCapabilities;
  generateImage(req: { prompt: string; negativePrompt?: string; width?: number; height?: number; seed?: number }): Promise<MediaResult>;
  /** A video `reference` makes this video-to-video; the provider needs `reference.url`. */
  generateVideo(req: { prompt: string; durationSec?: number; aspect?: "16:9" | "9:16" | "1:1"; reference?: Attachment }): Promise<MediaResult>;
  /** video -> text, one journaled call. `prompt` is the question or the caption instruction. */
  understandVideo(req: { attachment: Attachment; prompt: string; detailed?: boolean }): Promise<{ text: string; durationMs: number }>;
  transcribe(req: { attachment: Attachment }): Promise<{ text: string; durationMs: number }>;
  speak(req: { text: string; voice?: string }): Promise<MediaResult>;
}
```

`generateVideo` with a **video** reference is video-to-video (Fal: Kling / Wan / LTX-2, all
`{prompt, video_url}`); with an **image** reference it is image-to-video; with none, text-to-video.
`understandVideo` is what a chat workflow calls when it is handed a clip it cannot see.

```json
{
  "id": "att_9c2…",
  "modality": "image",
  "mime": "image/png",
  "bytes_len": 91450,
  "width": 1024,
  "height": 1024,
  "provider": "fal",
  "model": "fal-ai/flux/schnell",
  "cost_micro_usd": 3000,
  "prompt": "a watercolour cat"
}
```

A media result is an attachment plus provenance and cost: it can be fed back in as input to the next
turn, which is what makes "edit the photo I just made" work.

## 7. Limits (defaults, all configurable)

- 8 attachments per run.
- 20 MB per attachment; 64 MB total per run.
- Mime allowlist — `image/png`, `image/jpeg`, `image/webp`, `image/gif`; `audio/wav`, `audio/mpeg`,
  `audio/mp4`, `audio/ogg`; `video/mp4`, `video/webm`.
- Exceeding a limit is `media_too_large` / `media_invalid` at the boundary, never mid-run.

## 8. Cost accounting

Media is not priced in tokens. Every generated or transcribed piece of media carries its own cost and is
recorded with the unit the provider bills in:

| Operation | Unit | Example price |
|---|---|---|
| image generation | `image` | 3,000 µ$ per image |
| video generation (incl. video-to-video) | `second` | 40,000 µ$ per second |
| video understanding | `second` of video | 2,000 µ$ per second (Fal lists $0.01 per 5 s) |
| transcription | `minute` (audio) | 6,000 µ$ per minute |
| speech synthesis | `kchar` | 15,000 µ$ per 1,000 characters |

Input attachments are not billed by the harness or the runtime — the provider bills them as tokens
(vision) or seconds (audio) and that already lands in `tokens_in`/`cache_read_tokens` from real usage.

## 9. Error codes

| Code | When |
|---|---|
| `media_unsupported` | modality not accepted by the configured provider, and no hook/fallback |
| `media_invalid` | bad mime, unknown ref, missing metadata for the modality |
| `media_too_large` | over §7 limits |
| `media_provider_error` | the media provider failed; retryable per its own status |

## 10. Invariants (tested on both sides)

1. An attachment **never** changes `appPrefixHash`.
2. Bytes are never written to the journal, the prefix, or an event — ids and metadata only.
3. An unsupported modality fails **before** the provider call, with the modality and provider named.
4. Every generated artifact carries `provider`, `model` and `cost`, and the cost reaches usage records.
5. Generation is a journaled step: a resumed run does not pay for it twice.
6. The mock produces **real files** — a decodable PNG, a valid RIFF/WAVE, a playable GIF — so the tests
   assert bytes, not promises.
7. Understanding a clip is a journaled step: one provider call per run, replayed from the journal on
   resume, never billed twice.
8. A video is resolved by hook, then by the media provider, then it fails — in that order, and the run
   records which route produced the text.

## 11. Not in v1

- Bundled transcoding or frame extraction (no ffmpeg, no `image` crate) — hooks only.
- Duplex / streaming audio (a live voice call). Audio in and out exist; real-time does not.
- Video with audio tracks as *output*; a generated clip is silent.
- Provider-native video input on a **chat** provider. OpenAI and Anthropic take images and audio only;
  video reaches a model through Fal (understanding) or through frames, never as a chat part.
- Local frame extraction or transcoding. `frameExtractor` is a hook, not a bundled pipeline.
- Per-region media processing or a CDN in front of the blob store.

---

## 12. Implementation notes (harness v1) — additive, not normative

Recorded where §1–§11 left a choice to the implementation. Nothing above changes.

1. **TypeScript field names.** §6's JSON block is the runtime's serialisation of a media result. In
   `src/types.ts` the same values are `MediaResult` fields: `bytes_len` → `bytes` (inherited from
   `Attachment`), `cost_micro_usd` → `costMicroUsd`. `duration_ms`, `cost_micro_usd`-style snake_case is
   kept only where §2 already fixed it (`Attachment.duration_ms`).
2. **Which metadata is enforced.** The boundary (§7) enforces the mime allowlist, the per-run count and
   the size limits — a bad mime, a ninth attachment or a 21 MB file is `media_invalid` /
   `media_too_large` before the run exists. `width`, `height` and `duration_ms` are **advisory**: they
   cannot be derived without decoding the file, and a caller holding only a `url` cannot supply them at
   all. Adapters that need tokens or seconds bill from the provider's own usage, not from these fields.
3. **Artifact ids are derived from the call.** A generated attachment's id is
   `"att_" + sha256("media:" + idempotencyKey).slice(0, 12)`, so the same journaled call produces the same
   id across processes. That is what lets `reconcile(key)` recognise an artifact without a mapping table.
4. **Where bytes live.** `BlobStore` (`get`/`put`) is supplied by the caller; `memoryBlobStore()` and
   `directoryBlobStore(dir)` ship with the package. The media tools write the bytes under the artifact id
   and a small `${id}.meta.json` sidecar with the metadata, **before** returning — which is the durability
   point that makes a resumed run free.
5. **The mock's video output is a GIF**, and it is tagged `modality: "image"`, `mime: "image/gif"`: an
   animated GIF is a real playable animation and a real image file, and tagging it `video` would produce
   an attachment that §7's video allowlist then rejects on the way back in.
6. **OpenAI audio is wav or mp3.** `input_audio` documents those two formats, so `audio/mp4` and
   `audio/ogg` are `media_unsupported` for that provider with the format named — not a label the API
   rejects after the spend.
7. **Transcription has no artifact.** `transcribe` returns text plus a duration, so it produces a cost and
   a `media.generated` event (referring to the input audio) but nothing in `RunResult.artifacts`.
8. **No default Fal model ids.** `falMediaProvider` requires `imageModel`/`FAL_IMAGE_MODEL` (and the
   video/TTS/STT equivalents) and fails at construction without them; an invented id would fail later, in
   someone else's service, with a 404.
9. **`video.describe` is journaled at step `-1`.** Route two (§5) is one journaled step, but it is not a
   *model* step: no provider call, no tokens, no place in the conversation. Writing it at step 0 would make
   a resume attach a `video.describe` tool call to the assistant message of the model's first step, i.e. the
   model would see a tool it never called. A step number no model step can occupy keeps it in the journal
   (where exactly-once lives) and out of the prompt. Its result is shaped like a media-tool result
   (`media` + `provider` + `model` + `costMicroUsd`), so the existing provenance path counts the cost and
   emits `media.generated` with `tool: "video.describe"` on a fresh run *and* on a resume — one place.
10. **Where the description sits in the tail.** The `# Video: <name>` block is printed **immediately after
    that attachment's own `# Attachment:` block**, not in a separate list at the end: the clip and what was
    understood about it stay adjacent, so a reader never has to match ids. It is normalised (LF, no
    trailing whitespace) and capped at 4,000 characters before it is journaled, so a replay carries the
    same bytes. `appPrefixHash` is untouched either way — the note only ever reaches the tail.
11. **Resolution order, and the case in between.** §5's order is (1) `frameExtractor`, (2)
    `mediaProvider.understandVideo`, (3) fail closed. One case sits between (2) and (3): a *text* provider
    that declares `video` — in v1 that is the mock, which "sees name + metadata" — needs no conversion, so
    it keeps the attachment as-is instead of paying for a description. The CLI's `--no-video-in` flag exists
    to force route two in a local demo with exactly that provider; with a real provider it is unnecessary,
    because OpenAI and Anthropic do not take a clip.
12. **Cost for a clip with no duration.** §8 bills understanding per second of video. The harness bills
    `understandVideo`'s own `durationMs`, then `Attachment.duration_ms`, then **5 s** — never zero. The
    CLI reads the duration out of the MP4 `mvhd` box (`mp4DurationMs`, the same header-field approach as
    `imageSize`); WebM has no such reader, so a `.webm` bills the 5 s fallback.
13. **Fal's video calls are bindings, not branches.** `VideoUnderstandingSpec` and
    `VideoGenerationSpec` carry the endpoint, headers, body field names and the dotted response path; the
    queue executor (submit → poll → fetch) is written once. `fal-ai/video-understanding`
    (`textPath: "output"`, `{video_url, prompt, detailed_analysis?}`) and `fal-ai/marlin`
    (`textPath: "text"`, `{scene, events[], text}`) are two exported constants over one executor, and
    video-to-video vs image-to-video is which field the reference url lands in. A third model is a table
    entry. Note that no test opens a socket: the bodies and the pre-fetch guards are asserted against a
    fake `fetch`, which proves the package's half and not Fal's.
14. **A generated clip records its shape.** `MediaResult.mode` is `text-to-video`, `image-to-video` or
    `video-to-video`, decided by the reference's modality, and it is part of the journaled tool result — so
    "was this an edit of my clip or a fresh generation" is answerable afterwards without a mapping table.
