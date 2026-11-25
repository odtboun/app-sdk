# Before / after: the same feature, built twice

One mobile feature: a user asks for a five-second video from a sentence, the vendor takes about forty
seconds, and the user must be able to collect the result after closing the app.

`before/` builds it by hand, the way it is built today. `after/` builds it on the App SDK. Both talk to
the **same fake vendor** (`provider.ts`) over HTTP, with the same 40-second job, the same webhook secret
and the same prompt — so the difference is the client code, not the vendor.

```bash
# the whole thing, no account and no key: the vendor is local and the loop is the mock
node examples/before-after/before/run.ts
node examples/before-after/after/run.ts

# a two-second job instead of forty, for the impatient
BEFORE_AFTER_DELAY_MS=2000 node examples/before-after/before/run.ts
BEFORE_AFTER_DELAY_MS=2000 node examples/before-after/after/run.ts
```

`delayMs` is one explicit value in `config.ts`, never a hidden sleep: both sides wait the same wall
clock, which is the point of the comparison.

## The diff, in one screen

| What the feature needs | `before/` — by hand | `after/` — on the SDK |
|---|---|---|
| Submit the job | `POST /queue` + parse the handle | `invoke("video", { wait: false })` |
| Remember it across a restart | a `jobs` table, `node:sqlite`, hand-written SQL | the journal the SDK already writes |
| Track progress | poll the vendor, reconcile with the webhook | `runStatus(runId)`, `pending()` |
| Know when it finished | webhook receiver + signature check + timestamp skew + secret rotation + poll fallback | the journal's handle, resumed |
| Collect it later | read the row, fetch the bytes, cache them, serve them | `invoke("video", { runId })` returns the artifact |
| Retry the vendor | `retry.ts`: timeout per attempt, 5xx backoff with jitter, no retry on 4xx | inside the binding executor |
| Price the call | a constant, compared against a budget you also write | `unit × quantity` from the binding, checked **before** the submit |
| Charge twice by accident | a unique constraint and a "did I already submit?" check | the run id is the idempotency key |

## Lines, counted

`wc -l` on the day this was written, `before/` and `after/` only. The vendor (`provider.ts`, 184 lines)
and `config.ts` (33) are shared by both and excluded — they are the vendor's code and the app's config,
not the integration.

| | files | lines |
|---|---|---|
| `before/` backend — `jobs.ts`, `retry.ts`, `server.ts`, `webhook.ts` | 4 | **684** |
| `before/` demo driver — `run.ts` | 1 | 163 |
| **`before/` total** | 5 | **847** |
| **`after/` total** — integration and driver in `run.ts` | 1 | **136** |

**5.0× less code for the backend** (684 → 136); 6.2× including both drivers. Both numbers are the
honest ones depending on whether you count the demo harness.

## What moved, and what did not

**Moved into the SDK:** durability (a journal that survives the process), the resume path (a new process
continues the job without re-submitting or re-charging), metering (`unit × quantity`, checked before the
vendor is called), and the whole retry/poll/backoff layer.

**Stayed exactly where it was:** your auth (the SDK never sees a user), your database of record (it keeps
the artifact id, not the bytes), your paywall. The SDK adds a journal file and one binding row.

## The webhook, precisely

Two different things, in this order:

1. **The SDK's local loop does not receive webhooks.** A job is a journaled handle; the continuation is
   `invoke({ runId })`, which works with no server at all. That is why `after/` has no webhook endpoint.
2. **The hosted App Harness can deliver `run.completed` to your backend.** Configure
   `config.webhooks.run_completed = { "url": "…", "secret": "…" }` per app (or set `RUN_WEBHOOK_URL` for
   the whole deployment); delivery is an outbox with retries, signed `x-signature: sha256=<hex>` over the
   body with the app's secret. So a hosted app can keep the push, and a self-contained one does not need
   it.

`before/` verifies a vendor webhook because it has to: without the signature check it is an open
endpoint. The example rejects a forged signature (401) and accepts the previous secret during rotation
(200).

## What this does not show

- **No speed win.** The vendor is 40 of the 40 seconds. `after/` is not faster; it is smaller and it
  cannot lose the job.
- **The vendor adapter is not free.** `after/` still describes the vendor — as one binding row instead of
  a client. A vendor with a new protocol needs a new binding, not a new integration.
- **The mock loop.** Neither example needs a model key: the chat loop is the mock provider. Swap
  `mockProvider()` for `openAICompatibleProvider({ apiKey })` in `after/run.ts` and nothing else moves.
