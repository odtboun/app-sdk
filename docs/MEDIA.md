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

| Provider | image in | audio in | video in | image out | video out | audio out |
|---|---|---|---|---|---|---|
| `openai` (chat completions) | native — `image_url` part | native — `input_audio` part (audio-capable models only) | **fails closed** | tool | tool | tool |
| `anthropic` | native — `image` block (base64 or url) | **fails closed** | **fails closed** | tool | tool | tool |
| `mock` | sees name + metadata | sees name + metadata | sees name + metadata | real PNG | real GIF | real WAV |

"fails closed" means `HarnessError("media_unsupported")` with the modality and provider named in the
message, raised before the request is sent. It is never a downgrade to text-only.

**Video in, honestly:** neither text provider accepts video. v1 supports video attachments as
*references* — stored, described in the tail, billable when a media provider touches them — and offers a
`frameExtractor` hook: a caller-supplied async function `(attachment) => Attachment[]` that turns a clip
into image attachments. With no hook configured, video on a text provider fails closed with a message
that says exactly that. No ffmpeg is bundled, on either side; transcoding is the caller's pipeline.

## 6. Media provider (generation, transcription, speech)

Text providers answer text. Binary out is a separate provider class, called from a **tool** (in the
harness) or a **workflow step** (in the runtime), so it inherits durability and exactly-once accounting.

```ts
export interface MediaCapabilities {
  image: boolean;
  video: boolean;
  transcribe: boolean;
  speech: boolean;
}

export interface MediaProvider {
  readonly name: string;
  readonly capabilities: MediaCapabilities;
  generateImage(req: { prompt: string; negativePrompt?: string; width?: number; height?: number; seed?: number }): Promise<MediaResult>;
  generateVideo(req: { prompt: string; durationSec?: number; aspect?: "16:9" | "9:16" | "1:1"; reference?: Attachment }): Promise<MediaResult>;
  transcribe(req: { attachment: Attachment }): Promise<{ text: string; durationMs: number }>;
  speak(req: { text: string; voice?: string }): Promise<MediaResult>;
}
```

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
| video generation | `second` | 40,000 µ$ per second |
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

## 11. Not in v1

- Bundled transcoding or frame extraction (no ffmpeg, no `image` crate) — hooks only.
- Duplex / streaming audio (a live voice call). Audio in and out exist; real-time does not.
- Video with audio tracks as *output*; a generated clip is silent.
- Provider-native video input. No text provider in scope accepts it.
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
