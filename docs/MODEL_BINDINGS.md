# Model bindings: one executor, any model, any modality

Normative. Both sides implement this: `leftspin-harness` (TypeScript) and the runtime
(`mobile-agent-backend`, `crates/agentos/src/providers/binding.rs`). Shapes here are the contract;
`docs/MEDIA.md` still owns the attachment, tail and cost rules and this document does not repeat them.

---

## 1. The principle

There is no adapter per vendor. There is **one executor and a table**. A binding says where to send the
request, how the key travels, which field receives which input, where the answer is in the response, and
what it costs. Adding a model — a different clip-understanding VLM, a different image model, a
speech-to-text vendor, anything with an HTTP API — is a config row, not a code change.

The rule that makes this safe: **a binding that does not declare its mappings fails to load**, never
mid-run. A model that silently receives an empty prompt because a field name was wrong is worse than a
model you cannot configure.

## 2. The binding

```json
{
  "capability": "video_understanding",
  "provider": "fal",
  "model": "fal-ai/video-understanding",
  "endpoint": "https://queue.fal.run/fal-ai/video-understanding",
  "transport": "queue",
  "auth": { "header": "Authorization", "scheme": "Key", "env": "FAL_KEY" },
  "fields": {
    "prompt": "prompt",
    "video_url": "video_url",
    "detailed": "detailed_analysis"
  },
  "result_paths": ["output", "text"],
  "unit": "second",
  "price_micros_per_unit": 2000
}
```

| Field | Required | Meaning |
|---|---|---|
| `capability` | yes | What the app asks for: `image`, `video`, `video_understanding`, `stt`, `tts`. One binding per capability per app. |
| `provider` | yes | Free label for reporting (`fal`, `openai`, `replicate`, `local`). |
| `model` | yes | The vendor's model id. |
| `endpoint` | no | Absolute URL. Absent means `${base_url}/${model}`, where `base_url` comes from the provider's queue/sync root. |
| `transport` | yes | `sync` (one POST, answer in the response) or `queue` (submit → poll → fetch). Default `queue`. |
| `auth` | yes | `{header, scheme, env}` — the key is read from the environment at call time and never stored in the binding. |
| `fields` | yes | Semantic input → request field name, or `{ "name": "image_urls", "array": true }` when the endpoint takes a list. Absent field = that input is not sent. |
| `fields.extras` | no | Literal fields merged into every body (model pins, `enable_safety_checker`, language). |
| `result_paths` | yes | Ordered dotted paths into the response; the first that resolves wins. A list, not a string, because vendors disagree (`{output}` vs `{text}`). |
| `unit` | yes | `image`, `megapixel`, `second`, `minute`, `kchar`, `job` — the unit the vendor bills in. `megapixel` is FLUX/Z-Image/Krea (`$0.003/MP` for `flux/schnell`); `job` is a custom fal graph, which bills per run. |
| `price_micros_per_unit` | yes | Integer micro-USD per unit. No float money anywhere. |

`fields` keys are the fixed vocabulary: `prompt`, `video_url`, `image_url`, `audio_url`, `duration`,
`aspect`, `detailed`. Each value is either a field name or the array form:

```json
"fields": { "prompt": "prompt", "image_url": { "name": "image_urls", "array": true } }
```

The array form sends every input of that modality, in the caller's order — reference one is the
subject, the rest are style. Passing five references to a scalar field is refused before the fetch
(heading says how many would have been dropped) rather than sending the first and silently losing
four; that is an HTTP 422 *after* the upload and the queue on a real vendor, i.e. money spent. A model that needs something else uses `extras`; if it needs an input *derived*
from an attachment (a frame index, a language hint), that is a code change and should be a bespoke
binding, not a clever template.

## 3. What a request puts in a binding

The executor is given a fixed context — never a free-form map:

```
prompt      the caller's text (question or generation prompt)
video       attachment: url, mime, duration_ms, width, height   (nullable)
image       attachment: url, mime, width, height                 (nullable)
audio       attachment: url, mime, duration_ms                   (nullable)
params      caller-supplied {aspect, detailed, duration_sec, voice, …}
config      the app's config, for a vendor quirk
```

Mapping is by name: `fields.video_url` populated from context `video`, and so on. A capability that
receives the wrong modality is `media_invalid` **before** any HTTP call.

## 4. Transports

| Transport | Shape | Used by |
|---|---|---|
| `sync` | one POST, read `result_paths` from the response | mock providers, most image and STT APIs |
| `queue` | POST submit → poll `…/requests/{id}/status` → GET result → `result_paths` | Fal, and most long-running video/audio APIs |

Both need a **reachable URL** for binary inputs unless the vendor documents inline bytes. The runtime
mints an HMAC-signed, expiring, read-only artifact URL (`{artifact_id}:{app_id}:{exp}`) and hands that to
the vendor — never a user JWT, which would leak a session to a third party. In the library,
`createHarness({ upload })` is the same seam (`falStorage()` implements fal's two-step
initiate/PUT); without one, local bytes fail closed before the first fetch.

### 4a. The queue has a deadline, and it can be detached

A queue job is bounded by **wall clock**, not by a poll count: `poll.maxWaitMs`, default 600 s,
backing off 1.5× to a 5 s ceiling. The old bound was 120 polls × 250 ms ≈ 50 s, and no video model
on fal finishes in 50 s — every measured video job failed, at 53.7 s, 59.5 s, 71.1 s and 280.1 s.
The timeout error names the deadline and carries `status_url`/`response_url`, because the job is
usually still running.

`invoke({ wait: false })` posts the submit, journals the handle, and returns `{ runId, status:
"pending", job }`. `invoke({ runId })` resumes it — in any process, from the journal — and never
re-submits. `runStatus(runId)` and `pending()` are the reads. A `sync` binding refuses `wait:
false`: its answer *is* the response.

## 5. The invoke contract (runtime)

```
GET /v1/models
→ { "models": [ { "capability", "provider", "model", "transport", "unit",
                  "price_micros_per_unit", "available": true, "reason": null } ] }
```

`available: false` with a `reason` is how a deployment stays up when one vendor's key is missing — you can
always ask what the deployment can do. The harness's `app-harness describe` prints the same table locally.

```
POST /v1/models/{capability}
{ "input": "what happens in this clip?",
  "attachments": ["<artifact id>"],
  "params": { "aspect": "16:9" } }
→ 202 { "run_id": "…", "status": "queued", "stream_url": "…" }
```

Invoking is a **run**, not a request/response shortcut: it is journaled, isolated, leased, replayable and
metered like any other run, so a two-minute video job survives the app closing. The terminal output is:

```json
{ "text": "…",                    // when the model answers text
  "artifact_id": "…",             // when it answers bytes (image/video/audio)
  "modality": "video",
  "provider": "fal", "model": "…",
  "unit": "second", "quantity": 4, "cost_micros": 160000 }
```

A single binding call is one journaled step, so a resumed run replays the artifact instead of paying
twice — the same property `apply_side_effect` gives a real-world side effect.

## 6. Per-app override

An app may carry its own bindings (`config.models`), merged over the deployment defaults by `capability`.
That is how one customer points `image` at their own Fal account or a different vendor without a redeploy,
and how a deployment can offer a model only to one plan.

Validation is **strict at save, forgiving at boot**: a binding that cannot be executed is rejected when it
is uploaded (`400`), and a binding that becomes unavailable at runtime is reported by `GET /v1/models`
with `available: false` rather than failing every run that mentions it.

## 7. Shipped defaults

| Capability | Default model | Transport | Unit / price |
|---|---|---|---|
| `image` | `fal-ai/flux/schnell` | queue | image · 3,000 µ$ |
| `video` | `fal-ai/kling-video/…/video-to-video` (text, img, or video reference) | queue | second · 40,000 µ$ |
| `video_understanding` | `fal-ai/video-understanding` (or `fal-ai/marlin`, `result_paths: ["text"]`) | queue | second · 2,000 µ$ |
| `stt` | `fal-ai/whisper` | queue | minute · 6,000 µ$ |
| `tts` | configured model id | queue | kchar · 15,000 µ$ |

Mocks ship for all five, and produce **real bytes** (PNG, WAV, GIF) and deterministic text, so the offline
suites assert formats and costs rather than trusting them.

## 8. Not in v1

- **Upload-then-call** vendors that want the file pushed to their storage first (a second request). Today
  the runtime hands out a signed URL; a vendor that refuses URLs needs a new transport.
- **OAuth, request signing, per-request tokens.** `auth` is a static header from the environment.
- **Streaming model output** (token or frame). A binding returns a complete result; the chat path is
  where streaming lives.
- **Model-specific post-processing** — face detection, segmentation masks, reranking. Those are a bespoke
  binding with code, and should be a `Tool` rather than a capability.
- **Automatic model selection** (cheapest-that-works, fallback on 5xx). The table is explicit; routing
  between bindings is a separate decision.

---

## 9. Implementation notes (harness v1) — additive, not normative

Recorded where §1–§8 left a choice to the implementation. Nothing above changes.

1. **Field names.** The binding is §2's JSON verbatim: `src/media/bindings.ts` renames nothing, because
   the document is what a binding *is*. The **result** is camelCase in TypeScript (`costMicros`,
   `artifactId`, `price_micros_per_unit` stays as it is because it is part of the row). `app-harness call
   --json` prints §5's snake_case terminal shape (`artifact_id`, `cost_micros`), and that JSON is the wire
   form — same precedent as `docs/MEDIA.md` §12.1.
2. **Two places for extras.** `fields.extras` is constants (a model pin, `enable_safety_checker`, a
   language) — it is part of the row. `params.extras` is per-call vendor fields (`voice`, `seed`,
   `negative_prompt`, `image_size`): the fixed vocabulary cannot name them, and a field name per vendor is
   exactly the branch this design removes. Per-call wins over constant.
3. **Duration, and what is billed.** `params.duration` is sent **verbatim** (Fal documents the string
   `"5"`); `params.duration_sec` is the numeric form and is sent as a number. `params.bill_seconds` says
   what to bill when that is not what is sent: an edit of a clip takes no duration field, but its output
   length is what the vendor charges for (`docs/MEDIA.md` §6).
4. **A result path resolves to a value, then to a string.** A path may land on a string (`output`), on an
   object with `url` or `text` (`video: {url}`), or on a list of those (`images: [{url}]`); array indices
   are written as dotted segments (`images.0.url`). A binary capability whose path resolves to something
   that is not a URL is `media_provider_error`, not a filename.
5. **Auth.** Header names are lower-cased on the way out — HTTP is case-insensitive and that is what
   `fetch` sends. `deps.auth` (a key a caller already resolved, e.g. at provider construction) wins over
   `auth.env`, so an adapter that validates its key at construction does not need it in the environment
   too. A missing environment variable is `config_invalid` **before** the request, naming the variable.
6. **Queue transport details.** The submit may answer `status_url`/`response_url` (Fal) or a bare
   `request_id`, from which §4's `{endpoint}/requests/{id}/status` and `{endpoint}/requests/{id}` are
   derived. Terminal statuses are `COMPLETED`, `SUCCEEDED`, `OK`; `FAILED`, `CANCELLED` and `ERROR` fail
   with the vendor's status in the error. There is no retry and no fallback in v1 — §8 makes routing a
   separate decision, and a 5xx is `media_provider_error`.
7. **`mock://` is the one non-HTTP endpoint.** The mock's five defaults are `transport: "sync"`, no auth,
   `endpoint: "mock://local/<capability>"`, and `mockBindingFetch` answers them in-process. It reads the
   **body the executor built** and resolves the result URL to the bytes the provider produced, so a
   binding whose field names are wrong fails offline exactly as it would against a real vendor. That is
   what makes `app-harness call` work with no key, and what lets the offline suite assert formats and costs
   rather than trust them.
8. **`harness.invoke` is journaled at step `-2`** under the tool name `model.invoke`. Negative for
   `docs/MEDIA.md` §12.9's reason: it costs money, so it belongs in the journal, but it is not a model
   step, so it must never appear in the conversation a resume rebuilds. One intent is written before the
   request and one result after it; the bytes go to the blob store under
   `att_ + sha256("media:" + idempotencyKey)[0..12]`, never into the journal. A second invoke with the same
   `runId` and arguments returns the journaled record with `replayed: true`; a retry after a failure
   re-executes, which is the same policy a failed run has.
9. **The pre-binding spec types still work.** `VideoUnderstandingSpec` and `VideoGenerationSpec` are
   normalised into bindings (`falUnderstandingBinding`, `falVideoGenerationBinding`) and marked
   `@deprecated` rather than removed. A spec's `textPath` is tried first, then `output`, then `text`, which
   is what makes `fal-ai/marlin` work from a model id alone (`FAL_VIDEO_UNDERSTANDING_MODEL=fal-ai/marlin`).
10. **Prices come from the adapter's table.** `falModelBindings()` fills `price_micros_per_unit` from
    `MediaPricing` (`docs/MEDIA.md` §8), so an app that passes its own `pricing` still bills its own
    numbers. A capability whose model is unset is **absent** from the table rather than defaulted to an
    invented id (`docs/MEDIA.md` §12.8), and the error names the variable that would supply it.
11. **Availability.** `summarizeBindings` reports `available: false` with a `reason` when the binding's
    `auth.env` is unset: the local form of §5's `GET /v1/models`, so `app-harness describe` can always answer
    "what can this deployment do" without trying a call.
12. **One known divergence, on the runtime's side.** `crates/agentos/src/providers/binding.rs` spells the
    same row with flat `auth_header` / `auth_env` / `auth_scheme` and `price_micros`, and sends
    `duration_sec` as a number. §2's nested `auth` and `price_micros_per_unit` are the normative shape and
    what this side implements; the runtime should move to it rather than the harness adopting the flat
    spelling. Note 3 explains why the harness sends Fal's duration as a string.
