# Leftspin App SDK

<p align="center">
  <img src="https://raw.githubusercontent.com/odtboun/app-sdk/main/docs/assets/cover.png" alt="Leftspin App SDK — Run the AI loop inside your backend" width="100%" />
</p>

<p align="center">
  <strong>Byte-stable-prefix tool loop for mobile AI features</strong> · MIT · zero runtime dependencies · Node 22.12+
</p>

A **byte-stable-prefix tool loop** for mobile AI features. A library, not a program: import the loop
into your own backend — an Express handler, a Lambda, a worker — and it assembles your app's context
as a cacheable prefix, runs a bounded tool loop, streams, journals every step, and reports TTFT,
cache hits and cost per run.

No account, no network, no daemon, no working directory. Zero runtime dependencies.

**Not an agent harness.** A harness owns the envelope — a session, a shell, a browser, a
conversation, an operator. The Leftspin App SDK has none of those: it has no tools of its own, no
session, and no process. It runs the loop a general-purpose harness cannot: one app action,
inside your request, with your tools, a durable journal and a cost ceiling. **Leftspin Cloud** is
our managed product that runs this same loop across users — built on the App Harness engine, a
separate product with a name of its own. You can run the SDK yourself or on Leftspin Cloud.

```bash
npm i leftspin-sdk
npx leftspin init
npx leftspin run "find flights from Istanbul to Lisbon"
```

Two ways to run it, same loop and same context:

- **In your own service** — what the block above does. Nothing to deploy; the journal lives next to
  your process.
- **On Leftspin Cloud (or any App Harness deployment)** — `leftspin init --api … --app … --app-key sk_…`,
  store the app's own provider key with `leftspin provider set openrouter` / `fal`, then `leftspin push`,
  `leftspin run`, `leftspin runs tail` and `leftspin usage` all go to the service. See
  [docs/HOSTED_QUICKSTART.md](docs/HOSTED_QUICKSTART.md) for the five-minute path, the two keys,
  provider setup, usage, and every failure message. Cloud at [leftspinai.com/cloud](https://leftspinai.com/cloud).

```
[tool] search {"query":"find me a flight to Lisbon"}
[result] ok
Based on the tool result: {"query":"find me a flight to Lisbon","results":[{"title":"Example result for \"find me a flight to Lisbon\"","price_eur":89}]}
run 100ad64c → ok
  ttft 0ms · 2 step(s) · in 211 tok (121 cached, 57% hit) · out 39
  cost $0.000046 · prefix 2f20ac778676
```

That is a real run through the real loop with the mock provider: a tool round, a journal on disk, a
cost line. Add `OPENAI_API_KEY=sk-…` and the same command runs against a real model.

<p align="center">
  <img src="https://raw.githubusercontent.com/odtboun/app-sdk/main/docs/assets/loop.png" alt="One run, journaled: your backend calls the Leftspin App SDK, which packs a byte-stable prefix, calls any model, runs your tools, journals each step, and reports TTFT, cache hit and cost." width="100%" />
</p>

**Upgrading later** is `npm i leftspin-sdk@latest` and a restart: the journal on disk is migrated in
place when it is opened, old rows keep reading, and a downgrade is refused rather than guessed at.
[`CHANGELOG.md`](CHANGELOG.md) says which releases touch the journal schema and which touch packing;
[docs/UPGRADING.md](docs/UPGRADING.md) has the backup line, the rollback story, and what to do when you
also run the App Harness. `leftspin --version` prints what you are on.

---

## Why this exists

Three things go wrong when an app calls a model API directly. Each has a mechanism here, not a claim.

**1. The prompt is re-sent cold on every request.** Providers discount cached input by 50–90%, but
only on a byte-identical *prefix*. The natural implementation puts the user's message first and the
system prompt after, which makes every request a cache miss — and nothing in the API tells you. This
package assembles the prompt as a hash of your app context: same app, same bytes, same cache entry,
for every user. `prefixHash` is recorded on every run, so a prompt edit is attributable to a cost
change.

**2. A crash charges someone twice, or loses the work.** A run that dies between "I will charge the
card" and "the card was charged" cannot be resumed safely by guessing. Every tool call declares a
[mode](#tools-and-the-three-modes-of-a-side-effect), its *intent* is journaled before it runs, and the
journal decides what happens on resume. `test/crash.test.ts` kills a real process inside a tool and
asserts the effect count afterwards.

**3. Nobody can say what a run cost.** Token counts, cache reads, TTFT and money are journaled per
step, in integer micro-dollars, and reported as a metrics line — the same numbers the benchmark reads.

## Two ways to run it

| | **In your own service** | **Managed on Leftspin Cloud** |
|---|---|---|
| You write | your handler, ~90 lines — see `examples/server/` | nothing backend-shaped; the service is your backend |
| Tools | yes — your handlers, the model calls them | chat + media + hosted agent tool calling (`workflow: "agent"`): HTTP endpoints or client-executed tools — [docs/AGENT_TOOL_CALLS.md](docs/AGENT_TOOL_CALLS.md) |
| Journal, durability, cost | local SQLite journal; isolation is your user id | durable runs across app-closes and deploys, per-user isolation, quotas, metering |
| Best for | teams that want the loop inside an existing backend | teams that want the same loop as a hosted service with keys off the device |

Both use the same `leftspin/` directory and the same prefix-cache design, so this is a
deployment choice, not a rewrite.

### In your own service

`examples/server/server.mjs` is the whole thing, runnable, no framework and no dependencies:
SSE with correct framing and buffering headers, an abort when the app disconnects, a user id
from a header, a journal on disk, and S3 blobs when a bucket is configured.

```bash
node examples/server/server.mjs          # :8080, mock provider, no key needed
curl -N -X POST localhost:8080/chat \
  -H 'x-user-id: user-42' -H 'content-type: application/json' \
  -d '{"message":"find me a red kettle"}'
```

```
event: delta
data: {"text":"Based "}

event: delta
data: {"text":"on the"}

event: done
data: {"runId":"a767fa1e-…","status":"ok","costUsd":0.000015,"steps":1,…}
```

The shape to copy into your own backend — the library does the rest:

```ts
import { createHarness, openAICompatibleProvider, sqliteStore } from "leftspin-sdk";

const harness = await createHarness({
  context: "./leftspin",                     // prompt, tool declarations and evals, in git
  provider: openAICompatibleProvider({ apiKey: process.env.OPENAI_API_KEY! }),
  tools,                                     // handlers: behaviour only, the YAML is the schema
  store: sqliteStore({ path: "/data/journal.db" }),
});

const abort = new AbortController();
req.on("close", () => abort.abort());        // stop spending when the app goes away

const result = await harness.run(
  { input: message, user: { id: verifiedUserId } },
  { signal: abort.signal, onEvent: (e) => e.t === "text.delta" && send("delta", e.text) },
);
```

**Read [`docs/DEPLOY.md`](docs/DEPLOY.md) before choosing a host.** The one rule: the journal
needs a long-lived process with a writable disk. A serverless function keeps it in `/tmp`, so
resume and exactly-once quietly stop being true while everything still appears to work.
`examples/booking/run.ts` is the same loop as a CLI, if you want to see it without HTTP.

### Watch a crash not double-charge

Durability is the claim that is hardest to believe and easiest to show. Two commands, ten seconds:

```bash
node examples/crash-resume/demo.ts crash    # charges the card, then SIGKILLs itself mid-tool
node examples/crash-resume/demo.ts resume   # reconcile → replay, not re-run
node examples/crash-resume/demo.ts report   # charges: 1
```

The kill lands in the worst possible window: the journal has the intent, the money moved, the result
was never written. On resume the tool is *asked* whether it already ran (`reconcile(key)`) instead of
being re-run, and the recovered result is journaled. [examples/crash-resume/](examples/crash-resume/README.md)
explains the write order and why the idempotency key is not the provider's call id.

## What this guarantees, and what proves it

| Guarantee | Where |
|---|---|
| The app prefix is byte-identical across users and requests | `test/packager.test.ts` (100 plans → one hash; no CR, no trailing whitespace, no timestamp, no user id) |
| A prompt edit changes the hash, so cost changes are attributable | `test/packager.test.ts`, `test/appcontext.test.ts` |
| A crash between intent and effect never double-charges an unreconcilable tool | `test/crash.test.ts` (real `process.exit` inside the tool) |
| A reconcilable tool is reconciled instead of re-executed | `test/crash.test.ts`, `test/harness.test.ts` |
| Every exit path emits exactly one `run.end` | `test/harness.test.ts` |
| `maxCostUsd: 0` spends nothing, and budget is money not turns | `test/harness.test.ts` |
| Abort stops the provider *and* the running tool | `test/harness.test.ts` |
| Invalid tool arguments get one repair attempt, then a typed error | `test/harness.test.ts` |
| Streaming tool arguments split across frames assemble correctly | `test/providers.test.ts` (SSE written in 7-byte slices) |
| Cached tokens are counted once, not twice, against both providers | `test/providers.test.ts`, `test/canonical.test.ts` |
| The journal survives process death with the intent committed | `test/crash.test.ts`, `test/journal.test.ts` |

`npm test` runs all of it with `node --test` — no build step, no test framework, no mocks of `fetch`.

## The app context is a directory

Prompts live in your repo, reviewed like code, so `config_version` is a git SHA and an eval sits
beside the prompt it tests.

```
leftspin/
  app.md                 # YAML frontmatter = config, body = system prompt
  tools/<name>.yaml      # JSON Schema + reconciliation mode + `hot`
  prompts/<name>.md      # playbooks, loaded to the tail only when asked for
  evals/<name>.jsonl     # golden cases: {input, expect, tags}
  data/journal.db        # the journal (git-ignore this)
```

The prefix is assembled in a fixed order — system prompt, policy, examples, tool definitions — and
anything volatile (the user, the request, playbooks, artifacts) can only reach the tail. The packager
refuses a prefix containing CR or trailing whitespace before it is hashed.

**Everything that changes a prefix byte must be a file.** `hot: true` and `mode:` live in the YAML, not
in your code, so the hash is a function of the app repo rather than of a deploy.

`app.md` frontmatter:

```yaml
---
name: Boarding Pass
model:
  default: gpt-4o-mini
  scout: gpt-4o-mini
policy:                     # becomes a canonical-JSON block in the prefix
  guardrails:
    - Never invent a price, a seat number or an availability
  output:
    contract: plain text, at most 3 sentences
---
You are the booking assistant inside Boarding Pass…
```

### Or in code, when the app context is not a directory

A directory is the recommended shape — it is reviewable, diffable, and `configHash` is a git SHA.
It is not the only one: `defineAppContext` builds the same object in memory, which is what a test
does, and what a server does when its tools are constructed rather than declared.

```ts
import { createHarness, defineAppContext, memoryStore, openAICompatibleProvider } from "leftspin-sdk";

const harness = await createHarness({
  context: defineAppContext({
    systemPrompt: "You triage support tickets. Answer in the customer's language.",
    policy: { guardrails: ["Never promise a refund"] },
  }),
  provider: openAICompatibleProvider({ apiKey: process.env.OPENAI_API_KEY! }),
  tools: [
    {
      name: "lookup_order",
      description: "Find an order by its id.",
      schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      async run(args, ctx) {
        return db.orders.find({ id: (args as { id: string }).id, userId: ctx.user?.id });
      },
    },
  ],
  store: memoryStore(),        // sqliteStore({ path }) when it must survive a restart
});
```

Two rules carry over: `description` and `schema` are required on a programmatic tool (there is no
YAML to read them from), and `mode` still defaults to `idempotent` — say `reconcilable` or
`unreconcilable` explicitly for anything that moves money or sends a message. `loadAppContext(dir)`
is exported too, if you want a directory in a test but a different provider per test.

## Tools and the three modes of a side effect

A declaration is what the model sees; a handler is what runs. There is exactly one schema in the
project — the file — and arguments are validated against it, so a handler does not carry a second copy:
the fields it does carry are ignored, and the declaration wins. That is the difference between "fail
closed" and "ask every author to maintain two copies that must never drift".

```ts
// leftspin.config.ts — the same file your backend imports
export default {
  tools: [{
    name: "book_seat",
    description: "Book one seat on a flight for a named passenger. Charges the card on file.",
    mode: "unreconcilable",
    schema: { type: "object", properties: { flight_id: { type: "string" }, passenger: { type: "string" } },
              required: ["flight_id", "passenger"], additionalProperties: false },
    async run(args, ctx) {
      // ctx.user is this run's caller (same shape as RunInput.user): per-user tools
      // read it here rather than from module state, which would leak across
      // concurrent requests. ctx.idempotencyKey is stable across replays: pass it as a
      // dedup header and a retry collapses server-side.
      return await chargeCard(args.flight_id, ctx.idempotencyKey);
    },
  }],
};
```

The mode is the crash-recovery policy, and the SDK refuses to guess:

| Mode | Meaning | On resume after a crash |
|---|---|---|
| `idempotent` | running it twice is harmless | re-executed |
| `reconcilable` | you can ask "did my key land?" | `reconcile(key)` first; re-executed only if it says no |
| `unreconcilable` | neither of the above | the run **fails** with `tool_indeterminate` |

The idempotency key is `sha256(runId, step, tool, args)` — derived from what the call *is*, not from
the provider's call id. A model re-issued after a crash invents a new call id; keying on it would make
the key useless exactly when it matters.

## Getting your shape out of a model

`responseFormat: { type: "json_object" }` guarantees **parseable JSON, not your shape**. On its own it is
how an app ships eleven fields that all render as `""`: the model answers valid JSON with invented keys,
and nothing in the logs says so. There are two ways to fix that, and they compose.

**Ask the provider to constrain generation** (where it exists):

```ts
await harness.run({ input, responseFormat: { type: "json_schema", json_schema: { name: "translation", schema } } })
```

**Or hand the run a contract** — provider-independent, validated, repaired once:

```ts
const result = await harness.run({
  input: "안녕하세요",
  contract: {
    name: "translation",
    schema: {
      type: "object",
      properties: {
        translation: { type: "string" },
        level: { type: "string", enum: ["beginner", "intermediate"] },
      },
      required: ["translation", "level"],
      additionalProperties: false,
    },
    repair: 1,               // one more call, not a loop; 0 fails closed immediately
  },
});

result.output;  // the parsed object, when status is "ok"
```

The schema is stated in the **tail** with the request (never the prefix, so the cache is unaffected),
validated with the package's own validator, and an invalid answer costs exactly one repair — the failing
paths go back in the tail as `# Artifact: contract_issues`. Still invalid: `status: "error"`,
`reason: "contract_invalid"`, and `output.issues` lists the paths.

`json_schema` is passed through on OpenAI-compatible providers. Anthropic has no `response_format`, so a
request that sets one is refused (`schema_unsupported`) rather than sent with the field silently dropped —
use `contract` there instead.

### Constrain what the product needs, not what the schema can say

Measured on a real app (a Korean-learning iOS app whose old backend ran five chained calls): stating the
schema cut the work from five model calls to one. The next mistake cost more than the rewrite did.

The schema said `cultural.alternatives: string`. The model kept returning an **array of strings**, and the
app renders text and does not care — but every run paid a repair call:

```
$.cultural.alternatives: expected string, got array     3 runs out of 3
```

Accepting both spellings changed the same measurement from **2 calls, 1.49× the old cost** to **1 call,
0.46×**. So:

- prose fields: `anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }]`, joined in your
  own mapping layer;
- enums and ids: keep them strict — those are decisions, not formatting;
- `additionalProperties: false` on the object, always: it is the field that catches invented keys.

## What a run reports

```ts
{
  runId, status, output,
  metrics: { ttftMs, steps, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens,
             llmCostUsd, mediaCostUsd, costUsd,      // costUsd = llm + media
             providerCostUsd,      // the provider's own receipt, when it returns one
             reasoningTokens,      // the thinking billed inside tokensOut
             appPrefixHash, userBlockHash, prefixTokensEst, shape },
  events, steps, artifacts,   // artifacts: generated media, with provenance and cost
}
```

`shape` (`extract | media | converse | plan | research | transact | ui | batch`) is recorded so cost and
latency can be attributed per workload later, without the loop special-casing any vertical.

Every step in `result.steps` (and in the journal) carries the tool calls it asked for — parsed, not
a JSON string — so "what did this step want?" is a field and not an archaeology exercise:

```ts
result.steps[0]?.toolCalls;   // [{ id, name: "search_flights", args: { from: "IST", to: "LIS" } }]
```

`costUsd` is **our estimate** from a price table; `providerCostUsd` is **the receipt** from the provider
(OpenRouter returns one, and it differs the moment a router sends the request to a different vendor).
Both are reported because neither is the truth on its own: quote the estimate for planning, the receipt
to a customer. `reasoningTokens` is the part of `tokensOut` spent thinking — on a reasoning model it is
the dominant cost term, and a provider that does not report it leaves the field absent rather than zero.

Every run also ends with a terminal event, always exactly one:

```ts
{ t: "run.end", status: "ok" | "error" | "aborted" | "waiting", reason?, output? }
```

A run that dies without one leaves a client waiting forever, so that invariant has its own test.

## Media: images, audio and video

**Verified against fal, live** (2026-11-17, `scripts/live-media.mjs`, 7 calls, **$0.05512**):

| capability | model | billed | measured |
|---|---|---|---|
| image | `fal-ai/flux/schnell` | 0.786432 megapixel | $0.00236 · real JPEG, 409 KB |
| image edit | `fal-ai/flux/dev/image-to-image` | 0.786432 megapixel | $0.01966 · our own bytes uploaded first |
| video | `fal-ai/ltx-video` | 1 job | 123.7 s · $0.02000 |
| video understanding | `fal-ai/video-understanding` | 5 seconds | 12.9 s · $0.01000 |
| speech | `fal-ai/kokoro/american-english` | 0.032 kchar | $0.00064 |
| transcription | `fal-ai/whisper` | 0.0167 minute | $0.00010 · heard "The parcel arrived this morning." |
| submit → resume | `fal-ai/flux/schnell` | 0.786432 megapixel | one submit, $0.00236 |

Wall times move with the queue; the money did not move at all — every row equals
`unit × price` from fal's own rate card.

Two numbers are worth reading twice: the 118.6 s video job (the old 50 s ceiling would have
failed it, and the fixed one did not) and the megapixel rows, where our arithmetic matched the
vendor's published rate to the cent.

**Read this first if your app's work is a GPU job.** The speed and cache wins this package
advertises scale with **model calls per user action** and **tokens per call**. At one call and
zero tokens — which is every text-to-image, image-edit, video and TTS route — the SDK is
**1.0× on speed**, and the value is different: the journal, the accounting, the cost ceiling,
and a retry that does not pay twice. Measured on a real media app: vendor time was 96–99% of
wall clock and our overhead was ~0.1 s, so a 25.1 s baseline became 27.4 s and a 65.9 s
podcast stayed 65.4 s. That is parity, and parity is the honest ceiling for this workload.

What that value looks like, per route:

| you get | not because of caching, because of |
|---|---|
| a 5-minute job that survives app-close and deploys | the journal holds the vendor's job handle (`wait: false`) |
| "what did this gallery cost?" as one row | one run, N media steps (`invokeAll`) |
| a mis-set duration cannot cost $4 | the estimate is checked before the submit (`budget`) |
| a retried request costs nothing | the artifact is journaled under its idempotency key |
| "20 images and 40 s per user per day" | `usage({ userId })` over the journal |
| nothing double-charged after a crash | intent before effect, `reconcile` after (`examples/crash-resume/`) |

The normative contract is [`docs/MEDIA.md`](docs/MEDIA.md) — one document, implemented on both sides:
this SDK and the App Harness. Everything below follows from a single rule:

**Bytes never enter the prefix.** The app prefix is byte-stable across every user and every request; a
photo, a clip or a recording is unique per request. Put one in the system prompt and the prefix cache
never hits again, and the cost argument dies with it. So an attachment is handled in exactly two places:

| where | what goes there |
|---|---|
| the tail (uncached, per request) | one `# Attachment: <name>` block: the name, then the metadata as canonical JSON |
| a provider-native field | the bytes — `image_url`, `input_audio`, an Anthropic `image` block |

An attachment cannot change `appPrefixHash`. That is a test (`test/media.test.ts`), not a convention.

### Attach a file

```bash
leftspin init
leftspin run "what is on this receipt" --image ./receipt.png  # --image/--audio/--video, repeatable
leftspin describe --image ./receipt.png                       # what that run will send
```

```
media     mock (text): image audio video in
          mock: image video transcribe speech
attached  1 (receipt.png image/png)
```

The file is read, its mime is sniffed from the magic bytes (the extension is only a hint), its bytes are
hashed into an id — and the model receives the id and the metadata, in one block after the request:

```
# Request

what is on this receipt

# Attachment: receipt.png

{"bytes":3700,"height":32,"id":"att_01cb3ec…","mime":"image/png","modality":"image","width":48}
```

A text-only provider still gets that block, which is the point: it can reason about the attachment's
existence and shape even when it cannot see the pixels — and a resumed or replayed run shows the same
thing.

### The media loop, in one screen

```ts
import { createHarness, falStorage, mockMediaProvider } from "leftspin-sdk";

const harness = await createHarness({
  context: "./leftspin",
  provider,                                   // the text model, if the app has one
  mediaBindings: [fluxBinding],               // a table, not an adapter
  upload: falStorage(),                       // bytes → a URL the vendor can reach
  download: "lazy",                           // keep the vendor URL; blob(id) fetches later
  poll: { maxWaitMs: 600_000 },               // a GPU job is minutes, not 50 s
});

// one job, and it does not hold a request open
const { runId, status } = await harness.invoke("video", { prompt, params: { duration_sec: 5 }, wait: false });

// later, in another request or another process: the journal has the handle
const done = await harness.invoke("video", { prompt, params: { duration_sec: 5 }, runId });
await harness.runStatus(runId);               // pending → ok, with the result
await harness.pending();                      // everything still out

// a gallery: one run, N steps, one ceiling
const gallery = await harness.invokeAll("image", { prompt, count: 4, concurrency: 2, budget: { maxCostUsd: 0.20 } });
gallery.totalCostMicros;                      // one number for four images

// what a call will cost, before it exists
harness.estimate("video", { prompt, params: { duration_sec: 10 } }).costUsd;   // 4.00
```

`budget` on an invoke is checked **before** the submit, and the refusal names both numbers.
`download: "never"` returns only the vendor URL; `"lazy"` returns an artifact id and fetches
on `blob(id)` — a 5 s Kling clip is 7.3 MB, and copying it for a caller who already has a CDN
is egress for nothing.

### Video in: three routes

No chat provider in scope accepts a clip, so a video attachment is resolved in a fixed order, and the
order is a test (`test/video.test.ts`):

1. **`frameExtractor`**, if you supplied one — your pipeline turns the clip into image attachments. The
   frames go as images and the clip keeps its own tail block.
2. **`mediaProvider.understandVideo`**, when the media provider declares `videoUnderstanding` — one
   journaled call returns a description, which lands under the clip as a `# Video:` block.
3. **fail closed** — `media_unsupported`, naming both routes in the message.

```bash
leftspin run "what happens in this clip" --video ./clip.mp4 --no-video-in --media mock
```

```
note: mock provider: no API key found, replies are canned
[video] att_78d35e8632ae described · mock/video-understanding · $0.006000

[tool] search {"query":"what happens in this clip"}
[result] ok
Based on the tool result: {"query":"what happens in this clip","results":[{"title":"Example result for \"what happens in this clip\"","price_eur":89}]}

run 78aed58d → ok
  ttft 0ms · 2 step(s) · in 333 tok (182 cached, 55% hit) · out 38
  cost $0.006059 (llm $0.000059 + media $0.006000) · prefix 2f20ac778676
```

That clip is 3 s, so the understanding costs 3 × 2,000 µ$ — §8's per-second unit, read from the file's
own `mvhd` header (a clip with no readable duration bills the 5 s fallback). The tail the model sees:

```
# Request

what happens in this clip

# Attachment: clip.mp4

{"bytes":12197,"duration_ms":3000,"id":"att_78d35e8632ae","mime":"video/mp4","modality":"video"}

# Video: clip.mp4

clip.mp4 is a short clip with no audio track, described without decoding it. It is 3.0 s of video/mp4.
```

The prefix is `2f20ac778676` with the clip and without it: understanding adds tail, never prefix. The
call is journaled (`video.describe`, step `-1` — it is not a model step), so a resumed run replays the
description instead of buying it twice; `test/video.test.ts` kills a child process between the two writes
and proves the count stays at one.

`--no-video-in` exists because the *mock* text provider declares video (it reads the metadata block), so
route two would never run locally. With a real provider — OpenAI or Anthropic, neither of which takes a
clip — the description is the only way the model sees the footage, and no flag is needed.

```ts
const harness = await createHarness({
  context: "./leftspin",
  provider: anthropicProvider({ apiKey }),
  media: falMediaProvider({ apiKey: falKey }),   // fal-ai/video-understanding by default
});
```

Fal takes `video_url`, not bytes, so the clip must carry a `url` the service can fetch; without one the
call is `media_invalid` before any spend, naming the field. Which model, endpoint, field names and
response path are all a binding ([below](#any-model-any-modality)) — `fal-ai/marlin` differs in `model`
and `result_paths: ["text"]`, not in a second code path.

### Generate, transcribe, speak

Binary *out* is a side effect: it costs money and cannot be undone. So it runs inside a journaled step
under a `reconcilable` mode, and a resumed run replays the artifact id instead of paying twice — the
same crash discipline the booking example uses for a seat. The declarations live in your context like
any other tool (`tools/generate_image.yaml`); the handlers come from the media provider:

```ts
import { createHarness, mockProvider, mockMediaProvider } from "leftspin-sdk";

const harness = await createHarness({
  context: "./leftspin",          // declares tools/generate_image.yaml
  provider: mockProvider(),
  media: mockMediaProvider(),     // or falMediaProvider({ apiKey, imageModel: "…" })
});

const result = await harness.run({ input: "generate an image of a cat" });
result.artifacts;               // [{ id: "att_…", modality: "image", mime: "image/png",
                                //    provider: "mock", model: "mock-png-v1", costMicroUsd: 3000 }]
result.metrics.mediaCostUsd;    // 0.003
```

```
$ leftspin run "generate an image of a cat" --media mock
[tool] generate_image {"prompt":"generate an image of a cat"}
[result] ok
[artifact] att_95819dcfe165 image (image/png) · mock/mock-png-v1 · $0.003000 · generate_image
Based on the tool result: {"id":"att_95819dcfe165","modality":"image","mime":"image/png", …

run 3a518133 → ok
  ttft 0ms · 2 step(s) · in 313 tok (186 cached, 59% hit) · out 66
  cost $0.003073 (llm $0.000073 + media $0.003000) · prefix 04b3f61d85aa
```

That prefix is the same twelve characters as the run that only attached an image, because media never
touches it.

Media is priced per unit, not in tokens (`docs/MEDIA.md` §8): image 3,000 µ$ each, video 40,000 µ$ per
second, transcription 6,000 µ$ per minute, speech 15,000 µ$ per 1,000 characters. `costUsd` is the
total; `llmCostUsd` and `mediaCostUsd` say where it came from, and the budget ceiling covers both.

### What each provider takes

| provider | image in | audio in | video in |
|---|---|---|---|
| `openai` | native — `image_url` | native — `input_audio` (wav, mp3) | fails closed |
| `anthropic` | native — `image` (base64 or url) | fails closed | fails closed |
| `mock` | sees name + metadata | sees name + metadata | sees name + metadata |

"Fails closed" is `HarnessError("media_unsupported")`, raised **before** the request and naming the
modality and the provider — never a silent downgrade to a text-only prompt. For a clip those three "fails
closed" cells are the *chat* part only: the clip still reaches the model as text through
`videoUnderstanding` ([above](#video-in-three-routes)), one journaled call, or as frames through a hook:

```ts
const harness = await createHarness({
  context: "./leftspin",
  provider: anthropicProvider({ apiKey }),
  frameExtractor: async (clip) => myFramesFrom(clip),  // your pipeline, returns image attachments
});
```

With neither a hook nor an understanding provider, a video attachment is `media_unsupported` and the
message names both routes. With a hook, the frames are sent as images and the clip itself stays in the
tail.

The mock provider needs no key and no network, and its output is a **real file**: a decodable PNG, a
valid RIFF/WAVE, a playable two-frame GIF89a. `test/media.test.ts` decodes all three with code written
against the formats, so "the mock generates images" is a claim with bytes behind it.

### Any model, any modality

The provider classes above are a convenience. The mechanism is **one executor and a table**
([`docs/MODEL_BINDINGS.md`](docs/MODEL_BINDINGS.md)): a row says where to POST, how the key travels,
which request field receives which input, where the answer sits in the response, and what a unit costs.
Adding a model is a row — not a release.

```json
{ "capability": "video_understanding", "provider": "fal", "model": "fal-ai/video-understanding",
  "transport": "queue", "auth": { "header": "Authorization", "scheme": "Key", "env": "FAL_KEY" },
  "fields": { "prompt": "prompt", "video_url": "video_url", "detailed": "detailed_analysis" },
  "result_paths": ["output", "text"], "unit": "second", "price_micros_per_unit": 2000 }
```

`fields` maps semantic input (`prompt`, `video_url`, `image_url`, `audio_url`, `duration`, `aspect`,
`detailed`) to the vendor's own field names; an input the row does not name is **omitted from the body**,
never sent empty. `result_paths` is a list because vendors disagree (`{output}` vs `{text}`). `sync` is
one POST; `queue` is submit → poll → fetch.

```bash
leftspin call video_understanding --video ./clip.mp4 "what happens in this clip?"
```
```
mock/mock-video-understanding-v1 · video_understanding · 3 seconds · $0.006000
clip.mp4 is a short clip with no audio track, described without decoding it. It is 3.0 s of video/mp4.
```

A vendor this package has never heard of — its own model, field names and price, in one flag:

```bash
leftspin call video_understanding --video ./clip.mp4 "what happens?" \
  --binding '{"capability":"video_understanding","provider":"acme","model":"acme/vision-7b",
    "endpoint":"mock://local/video_understanding","transport":"sync",
    "auth":{"header":"","scheme":"","env":""},
    "fields":{"prompt":"instruction","video_url":"video_url"},"result_paths":["output"],
    "unit":"second","price_micros_per_unit":5000}'
```
```
acme/acme/vision-7b · video_understanding · 3 seconds · $0.015000
clip.mp4 is a short clip with no audio track, described without decoding it. It is 3.0 s of video/mp4.
```

In your backend it is the same table and the same executor, and the call is a journaled step — invoke
twice with the same `runId` and it replays the artifact instead of spending again:

```ts
const harness = await createHarness({ context: "./leftspin", provider, mediaBindings: [binding] });
const out = await harness.invoke("video_understanding", { prompt: "what happens?", attachment: clip });
out.text;        // "…"
out.costMicros;  // 6000 — 3 s × 2,000 µ$, from the row's unit and price
```

`leftspin describe` prints the table, the local equivalent of the App Harness's `GET /v1/models`; a row whose
key is missing shows as unavailable with the variable named. `test/bindings.test.ts` runs a made-up vendor
with different field names, a dotted path into an array and a price per minute through the *same*
`invokeBinding` as Fal, which is the proof that no vendor is a code path. What a binding deliberately
cannot do — upload-then-call, OAuth, streaming, reranking, cheapest-that-works routing — is
[§8](docs/MODEL_BINDINGS.md#8-not-in-v1).

## Benchmarks

`leftspin bench` compares two prompt layouts on the same content and the same model: the packager's
(stable prefix first) against the shape a hand-rolled `fetch` produces (timestamp first). Numbers come
from provider usage, not from arithmetic on characters.

```
$ leftspin bench --iterations 20

mock · gpt-4o-mini · 20 requests/layout · simulated usage (mock provider)
prefix ≈ 307 tokens (estimated from characters)

  layout     ttft p50   ttft p95   hit rate   tokens in   cache read   cost/req      per 1M req
  harness   0ms        0ms        95%        129         2499         $0.000015   $15
  naive     0ms        0ms        0%         2832        0            $0.000026   $26

  harness vs naive: -42.1% per request
  cache read is 50% cheaper than fresh input here, and the saving
  scales with the prefix: this measures the discount your provider actually gives.
```

**Read the delta, not a headline — and do not quote this table.** The rows above are a mock-provider
run: arithmetic on a price table, printed so the shape of the output is visible. It is not a measurement
of your provider's cache. The saving is bounded by two things — how much your provider discounts cached
input, and how big the prefix is — so a 50% discount at a 300-token prefix is about −40%, and 90% at 6k
tokens is where −62% comes from. Both are your provider's numbers to confirm:

```bash
OPENAI_API_KEY=… leftspin bench --live --iterations 5
```

A live hit rate of 0 usually means the prefix is under the provider's ~1024-token minimum, or one byte
in it changes per request. [docs/BENCH.md](docs/BENCH.md) has the three causes, the queries to run in
production, and what the bench deliberately cannot see.

## Reading the stream without dropping frames

The wire is `text/event-stream` and **a frame can arrive split across reads**, or three frames can
arrive in one. A parser that treats one `read()` as one event silently loses content — this shipped in
a real Swift client and looked like "the model stops mid-sentence":

```ts
let buffer = "";
for await (const chunk of res.body!) {
  buffer += new TextDecoder().decode(chunk, { stream: true });
  // split on the blank line that terminates a frame, keep the remainder for the next read
  const frames = buffer.split("\n\n");
  buffer = frames.pop() ?? "";
  for (const frame of frames) {
    for (const line of frame.split("\n")) {
      if (line.startsWith("data: ")) {
        const event = JSON.parse(line.slice(6));
        if (event.t === "text.delta") process.stdout.write(event.text);
      }
    }
  }
}
```

Two rules: buffer until `\n\n`, and keep the trailing partial frame. The App Harness's `GET /v1/runs/{id}/events`
sends the same framing, so one parser covers both.

## Running against the App Harness (durability you cannot get on a laptop)

The same interface, one config change:

```ts
import { createRemoteHarness } from "leftspin-sdk/client";   // no node:* imports — bundles for RN/Expo

const harness = await createRemoteHarness({
  baseUrl: "https://api.leftspinai.com",
  appKey: "pk_live_…",                        // publishable key — safe in the app
  externalUserId: user.id,
});
```

The `/client` entry is the same remote adapter with a three-file closure and **zero Node builtins** —
that is the entry for an app (React Native, Expo, a browser). The package root (`leftspin-sdk`)
carries the local loop and its `node:fs` / `node:crypto` imports and is for your own backend.

Approval-gated runs: `run()` returns with `status === "waiting"` when a run parks on a gate.
`getRun(runId)` returns the deployment's record (`run`, `steps`, `approvals`, `artifacts`,
`side_effects`, `usage`, `tool_calls`); `approve(runId, approvalId, "approve" | "reject", note?)`
releases it; `cancel(runId)` stops a run; `wait(runId)` polls until the status is no longer
`queued`/`running` and returns `{ runId, status, output?, reason? }` (status is the deployment's
own: `completed`, `failed`, `canceled`, or `waiting` — approve, then `wait()` again).

Hosted agent tool calling: `harness.agent(message, { maxRounds, maxToolCalls, onEvent })` creates a
`workflow: "agent"` run on the deployment — a bounded, journaled model ↔ tool loop — and streams
`tool.call` / `tool.completed` / `tool.failed` events. Tool declarations in `leftspin/tools/*.yaml`
carry hosted fields (`executor: http | client`, `endpoint`, `secret`, `timeout_ms`,
`max_result_bytes`, `approval`, `cost_micros`) that `leftspin push` uploads and the local loop
ignores. Client-executed tools park the run with `status === "waiting"`; answer them with
`submitToolResult(runId, callId, result)` or `submitToolError(runId, callId, message)`, then
`wait(runId)`. `getToolCalls(runId)` returns the journal rows. The endpoint contract, HMAC
signing, reconcile flow, limits and security rules are in
[`docs/AGENT_TOOL_CALLS.md`](docs/AGENT_TOOL_CALLS.md). The CLI counterpart is
`leftspin agent "<message>" --max-rounds 6 --max-tool-calls 16`.

Wire contract: `POST /v1/session` → `POST /v1/runs` → SSE `GET /v1/runs/:id/events`, with the terminal
status read from `GET /v1/runs/:id` (the resource is authoritative; inferring "did it finish" from
event names breaks the first time the server adds one).

Media crosses this boundary as **ids, never bytes**: `run({ attachments })` sends
`attachments: ["att_…", …]` in the create body, so the App Harness needs a blob store and an upload endpoint
(`POST /v1/attachments`, `docs/MEDIA.md` §2). A `media.generated` event on the stream is mapped into
`result.artifacts`. Neither path is verified against a live App Harness — the adapter is tested against the
documented contract, and `mapEvent` is the hook for an App Harness that says something new.

### Shipping the context to the App Harness

`leftspin/` is the source of truth on your side, so the App Harness takes a normalised snapshot of it
rather than reading your files:

```bash
npx leftspin push --api https://app-harness.example.com \
  --app app_… --secret-key sk_…          # or LEFTSPIN_API / LEFTSPIN_SECRET_KEY
```

```
pushed    1 · active
prefix    9af73a0f14e6762a · ~297 tokens
tools     3 inline, 3 declared
```

Each push is an immutable version, and every run records the version and the prefix hash it used — so
"the answers got worse" and "the bill went up" are attributable to one prompt edit. Pushing the same
bytes twice reuses the version instead of creating one. `--dry-run` prints exactly what would be sent
and touches no socket, which is what CI does.

## What this cannot do

Not a limitation to discover later — the list is the design.

- **Survive a dead machine.** Local runs resume from SQLite on the same box. Nothing survives the box.
  That is what the App Harness's Postgres journal is for.
- **Serve many tenants safely.** The SDK is single-tenant by construction; isolation, quotas and
  fairness belong to whatever is running it.
- **Run untrusted code.** There is no sandbox here, and there will not be one. A `compute` tool is a
  tool you write against whatever provider you trust.
- **Learn across users.** The outcome loop needs volume and cross-run data.
- **Compact a 200k-token context.** Not the workload: a mobile request is a bounded prefix plus one
  user turn, and the lever is caching, not compaction.
- **Push to a device.** Delivered by the app or the App Harness, never by a library in the request path.
- **Transcode or extract frames.** No ffmpeg, no image library. Video in is a hook you supply
  (`frameExtractor`), a description from a configured media provider, or a typed error; the mock's
  "video" output is a two-frame GIF, which is an animation, not a codec.
- **Verify Fal in CI.** No test opens a socket to Fal: `test/video.test.ts` drives it through a fake
  `fetch` to assert the request bodies and the pre-fetch guards, which proves this package's half and not
  the service's. A live run is a manual step — `scripts/live-media.mjs` is that step, and it is what the
  table below records. It costs about $0.06 at the time of writing.
- **Keep media durable.** The SDK writes attachment bytes only where you point it (`blobs`); the
  journal stores ids and metadata. Cross-machine media storage is the App Harness's blob store.
- **Speak every vendor's dialect.** A binding is a URL, a static header, a field map and a result path.
  Upload-then-call vendors, OAuth or request signing, streaming output and model-specific
  post-processing are out (`docs/MODEL_BINDINGS.md` §8) — the first two need a new transport, the last
  two are a `Tool` with code.

## Requirements and defaults

- **Node 22.12+** to use the package (`node:sqlite`). Running the tests from source needs **22.18+**,
  where TypeScript type stripping is on by default (or pass `--experimental-strip-types`). There is no
  build step in the dev loop, which is why `node --test` reads the `.ts` sources directly. Node 22 prints
  one `ExperimentalWarning` for `node:sqlite`; Node 24+ ships it stable.
- **Zero runtime dependencies.** `dependencies` is `{}` — providers are `fetch`, the journal is
  `node:sqlite`.
- Limits: `maxSteps` 6, `maxCostUsd` 0.25, tool timeout 10s, 4 parallel tool calls per step, a 4k-char
  user block; media: 8 attachments per run, 20 MB each, 64 MB total, and a mime allowlist per modality.
  All override per instance or per run.
- JSON Schema is a documented subset that **fails closed**: a keyword the validator cannot enforce is a
  config error at startup, never a silently ignored field.

## Commands

```bash
leftspin init [dir]           # scaffold leftspin/ (never overwrites a prompt)
leftspin init --api <url> --app <id> --app-key sk_… --publishable-key pk_…
                              # same scaffold + leftspin/hosted.json, pointed at a deployment
leftspin run "<input>"        # one run, streamed, then a metrics line (--local forces in-process)
leftspin agent "<message>"    # hosted agent workflow: tool calls + text (--max-rounds, --max-tool-calls)
leftspin dev                  # interactive loop
leftspin eval [name…]         # golden cases, per-tag pass rate, p50/p95, cost/run
leftspin call <capability>    # one model binding: text, or an artifact id and its cost
leftspin bench [--live]       # two prompt layouts, measured
leftspin describe             # the context, its hashes, tools and their modes
leftspin config               # resolved provider, model, paths
leftspin push                 # upload the context to the deployment (uses hosted.json + LEFTSPIN_APP_KEY)
leftspin runs tail <id>       # follow a run on the deployment until terminal
leftspin provider set <name>  # store an app provider key on the deployment (openrouter, fal, or <name>)
leftspin provider list        # list stored provider key names + versions
leftspin usage                # app plan/caps/spend + one user's usage (--window day|week|month)
leftspin pending              # media jobs submitted and not finished
```

Flags: `--dir`, `--provider`, `--model`, `--api-key`, `--base-url`, `--journal`, `--user`, `--playbook`,
`--image`, `--audio`, `--video`, `--media`, `--shape`, `--max-steps`, `--max-cost`, `--max-rounds`,
`--max-tool-calls`, `--iterations`,
`--live`, `--json`, `-q`; `call` adds `--binding`, `--param`, `--url`; `push` adds `--api`, `--app`,
`--secret-key`, `--dry-run`; hosted commands add `--local`, `--app-key`, `--publishable-key`,
`--window` (hosted commands default to `leftspin/hosted.json` + `LEFTSPIN_APP_KEY`). `leftspin help`
for the full text.

Env: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `LEFTSPIN_PROVIDER`, `LEFTSPIN_MODEL`,
`LEFTSPIN_API_KEY`, `LEFTSPIN_API`, `LEFTSPIN_SECRET_KEY`, `LEFTSPIN_MEDIA` (`mock | fal | none`), and for
`--media fal`: `FAL_KEY`, `FAL_IMAGE_MODEL`, `FAL_VIDEO_MODEL`, `FAL_TTS_MODEL`, `FAL_STT_MODEL`. A `.env`
in the working directory is read if present.

## From source

```bash
git clone https://github.com/odtboun/app-sdk && cd app-sdk
npm install
npm test                                   # node --test, no build step
node examples/booking/run.ts "find flights from Istanbul to Lisbon"
npm run build && npm pack --dry-run        # ~334 kB tarball (dist + src + docs), MIT
```

`ARCHITECTURE.md` explains the write ordering, the crash windows and why the idempotency key is derived
from content. `AGENTS.md` is the entry point for a coding agent — the hard rules, the invariants that
have tests, and the list of things it must not claim.

## Licence

MIT.
