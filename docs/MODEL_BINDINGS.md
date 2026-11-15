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
| `fields` | yes | Semantic input → request field name. Absent field = that input is not sent. |
| `fields.extras` | no | Literal fields merged into every body (model pins, `enable_safety_checker`, language). |
| `result_paths` | yes | Ordered dotted paths into the response; the first that resolves wins. A list, not a string, because vendors disagree (`{output}` vs `{text}`). |
| `unit` | yes | `image`, `second`, `minute`, `kchar` — the unit the vendor bills in. |
| `price_micros_per_unit` | yes | Integer micro-USD per unit. No float money anywhere. |

`fields` keys are the fixed vocabulary: `prompt`, `video_url`, `image_url`, `audio_url`, `duration`,
`aspect`, `detailed`. A model that needs something else uses `extras`; if it needs an input *derived*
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
the vendor — never a user JWT, which would leak a session to a third party.

## 5. The invoke contract (runtime)

```
GET /v1/models
→ { "models": [ { "capability", "provider", "model", "transport", "unit",
                  "price_micros_per_unit", "available": true, "reason": null } ] }
```

`available: false` with a `reason` is how a deployment stays up when one vendor's key is missing — you can
always ask what the deployment can do. The harness's `leftspin describe` prints the same table locally.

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
