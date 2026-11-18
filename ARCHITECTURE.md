# Architecture

Read this before changing the loop. It explains the write ordering, the crash windows, and the three
decisions that are easy to get subtly wrong — each with the test that pins it.

The short version: **the journal is the only state, and the ordering of its writes is the correctness
argument.** Everything else (streaming, budgets, metrics) is bookkeeping on top of that.

---

## 1. The three nouns

```
AppContext ──► appPrefix (bytes, hashed)  ─┐
                                           ├──► ChatRequest ──► Provider ──► ChatEvent stream
per-user block ──► userBlock (frozen)   ───┤                             │
                                           │                             ▼
request ─────────────────► tail ───────────┘              tool calls ──► Tool ──► result ──► step
```

- **AppContext** — a directory on disk. Files, not rows, so prompts are reviewed in a PR and the
  config version is a git SHA.
- **CachePlan** — the packaged bytes: `appPrefix` (shared by every user of the app), `userBlock`
  (frozen per run), `tail` (this request). Each part has a hash; the run records all three.
- **Run** — a journaled sequence of steps. A step = one provider call plus the tool calls it asked for.

## 2. Write ordering, and why

Per step, in this order:

| # | Write | If the process dies immediately after |
|---|---|---|
| 1 | `putIntent` for each tool call (before it runs) | the effect may or may not have happened → §3 decides |
| 2 | execute the tool | same as above |
| 3 | `putResult` | the effect happened; the intent is there to reconcile against |
| 4 | `putStep` (usage, cost, text) | the step is *not* counted as done, so it is re-driven |

**The step record is written last, on purpose.** Writing it before the tools run would mean a crash
leaves a journal that says "step 0 completed" while the side effects never happened: resume would skip
the step and the run would "succeed" having done nothing. `test/harness.test.ts` covers the ordering
through the four recovery cases; `test/crash.test.ts` covers it with a real `process.exit`.

The unit of durability is the **step**. Token deltas are not journaled individually — the journal
records a step's text once. `journal.batchEvents: false` flushes every event if a consumer needs that,
at the cost of a write per delta.

## 3. The crash windows

State after a crash inside a tool call, and what happens on resume:

```
          putIntent            execute              putResult
             │                   │                     │
  ───────────●───────────────────●─────────────────────●───────────►
     W1      │        W2         │         W3          │    W4
  no intent  │  intent, no effect│  effect, no result  │  result
```

| Window | Journal state | `idempotent` | `reconcilable` | `unreconcilable` |
|---|---|---|---|---|
| W1 | nothing | re-runs | re-runs | re-runs |
| W2 | intent, no result | re-runs (1 effect) | `reconcile(key)` → found? use it : run | **fails** `tool_indeterminate` |
| W3 | intent, no result | re-runs (2 effects, both safe) | `reconcile` finds it → 1 effect | **fails** — refusing is the point |
| W4 | result present | replayed, never re-run | replayed | replayed |

W2 and W3 are indistinguishable from inside the process — that is why the mode exists and why guessing
is not one of the options. An `unreconcilable` failure is a *correct* outcome: a double charge is
worse than a run that needs a human.

`test/crash.test.ts` spawns a child that exits inside a tool and asserts the effect count for all four
windows.

## 4. The idempotency key is derived from content, not from the provider

```ts
idempotencyKey = sha256(runId, step, tool, canonicalJson(args))
```

`docs/APP_HARNESS_PLAN.md` §6 proposed `sha256(runId, step, callId)`. That is wrong for the case the
key exists for: after a crash the model is re-asked, and a real provider invents a **new** `callId`.
The key would change, the deduplication would miss, and the side effect the key was protecting would
fire a second time — silently, because nothing errors.

Deriving from content has one consequence worth stating: two *identical* calls in the same step (same
tool, same canonical args) collapse into one key. That is almost always a model bug rather than intent,
and collapsing is the safer failure. `test/harness.test.ts` proves the key survives a new `callId` and
a different key order in the args.

## 5. Cost arithmetic

Prices are USD per **million** tokens, so `tokens × price` is already micro-dollars:

```ts
microUsd = tokensIn * inputPerMTok + cacheRead * cachedInputPerMTok
         + cacheWrite * cacheWritePerMTok + tokensOut * outputPerMTok   // integers throughout
```

Accumulating integers means a 12-step run cannot drift by a rounding error and a budget comparison
cannot flip on one. `costMicroUsd` is the only place money is computed (`src/util/money.ts`), with
`test/canonical.test.ts` asserting the arithmetic at list prices.

Provider usage is normalised into three disjoint counts at the adapter boundary, because providers
disagree about whether `prompt_tokens` includes cached tokens:

| | `tokensIn` | `cacheRead` | `cacheWrite` |
|---|---|---|---|
| OpenAI | `prompt_tokens − cached_tokens` | `cached_tokens` | 0 |
| Anthropic | `input_tokens` | `cache_read_input_tokens` | `cache_creation_input_tokens` |

Getting the OpenAI case wrong double-charges every cached request and reports a hit rate above 100%.

## 6. What the prefix hash covers

`appPrefix.hash = sha256(canonicalJson({ system, tools }))`.

Tool schemas are **not** pasted into the system text: every provider has a native field for them, and
duplicating them would pay for the schemas twice. They are still part of the cacheable prefix — the
hash covers them, so a schema edit invalidates the cache and a cost change is attributable.

Two cache breakpoints (Anthropic reads them as `cache_control`, OpenAI ignores them and caches
automatically above its threshold):

1. `appPrefix` — identical for every user of the app, so it hits across the whole user base.
2. `userBlock` — frozen at run start. Mutating it mid-run would invalidate the prefix, so the SDK
   never does; a new day, a new session or an explicit refresh is what changes it.

The prefix must be a pure function of the app context. `assertPrefixStable` refuses CR, trailing
whitespace and a trailing newline before the bytes are hashed, and `test/packager.test.ts` asserts
that 100 runs across different users produce one hash and that no user id, timestamp or request id
can appear in it.

## 7. Concurrency and state

- **No module state.** Two instances in one process share nothing. The mock provider's prefix cache is
  per instance for exactly this reason.
- **One writer per run.** The journal assumes a single run owner; `node:sqlite` in WAL mode gives
  concurrent readers and one writer per process, with `busy_timeout` for the multi-process case.
- **Bounded parallelism inside a step.** Tool calls in one step are independent by construction, but
  they share a rate limit and a wallet, so at most `maxConcurrentTools` (default 4) run at once.
- **No queue, no scheduler.** Runs are independent; serialising per `(app, user)` is the App Harness's job,
  because a library cannot hold a lock that outlives its process.

## 8. Durability, stated honestly

`synchronous = NORMAL` with WAL: a process crash loses nothing, a power cut can lose the last
transaction. If you need the stronger guarantee it is one pragma away and it costs a write per step.

Local runs resume from SQLite **on the same machine**. Nothing survives the machine. That is the line
between this package and the App Harness, and it is deliberate: cross-machine durability means leases,
fencing and a shared journal, which is a different product with a different failure surface.

## 9. Deliberately absent

| Not here | Why | Where it belongs |
|---|---|---|
| Sandbox / code execution | a library that ships a shell becomes a security product | the app, or a `compute` tool against a provider it trusts |
| Multi-tenancy, quotas, fairness | needs a shared journal and a scheduler | the App Harness |
| Context compaction | the workload is a bounded prefix plus one user turn | nowhere — the lever is caching |
| Plugins / tool marketplace | the maintenance bill without the community | nowhere in v1 |
| Retries of a whole run | the journal, not a supervisor, decides what to redo | the caller: `run({ runId })` |

## 9a. Refused on purpose, with the reason on the record

These came back from a real integration as requests, and they are declined rather than
queued. Each one is a design decision with a cost, not a missing feature:

| Asked for | Why not | What to do instead |
|---|---|---|
| A second event vocabulary inside the loop (e.g. `reasoning` / `usage` events alongside the existing ones) | two vocabularies drift, and every consumer has to handle both; the `Event` union is the contract a UI streams | put provider-specific payloads on the existing event that owns them (`usage` on the usage chunk, receipts on `metrics.providerCostUsd`) |
| `RunInput.tools` — a tool registry per run | a tool set that varies per request makes the prefix vary per request, which is the cache bug this package exists to prevent; it also makes two runs' journals incomparable | register tools once at construction; one instance per app is the shape |
| A cross-run trace store / an aggregation service in the library | that is a backend, with retention, indexes and an operator; shipping a half of one is worse than shipping none | the journal is a table; query it (see `docs/BENCH.md` for the two queries that matter) |
| "One journal per user" as a supported pattern | it multiplies files, breaks budget and quota accounting, and makes the safety of a side effect depend on a filename | one instance, many users: `ctx.user` is on every tool context, and isolation is the caller's identifier |

The pattern behind all four: this package owns the loop and the journal, and refuses to own
a *second* copy of anything the platform already owns — tool registries, trace stores,
tenant routers. A second copy is where the two silently disagree.

## 10. Deviations from `docs/APP_HARNESS_PLAN.md`

The plan is the spec this was built against. Where the implementation differs, here is why and what
changed:

1. **`Store` gained `putIntent` / `putResult` and a `finishRun`.** §5 had only `createRun`,
   `appendEvents`, `putStep`, `getRun`. Without an intent primitive the "never execute before the intent
   is journaled" rule was enforceable only by convention.
2. **The idempotency key is content-derived**, not `(runId, step, callId)` — see §4.
3. **`ChatRequest`, `ChatEvent` and `ToolCtx` are defined.** They were referenced by §5 and never
   specified.
4. **`Tool.hot` moved to the YAML declaration.** Anything that changes prefix bytes has to be a file, so
   the hash is a function of the app context rather than of a deploy.
5. **`run.end.status` gained `"aborted"`** — a user cancelling is not a failure, and clients branch on
   it differently.
6. **A step is written after its tools ran**, not at the end of the provider call — see §2.
7. **Tabs in the prompt body are preserved**, not stripped. The plan's "no tabs" rule would corrupt
   code blocks and YAML indentation in a prompt; byte-stability is achieved by normalising what can vary
   (CRLF, trailing whitespace) and leaving what cannot.
8. **SQLite is `node:sqlite`, not `better-sqlite3`.** Zero runtime dependencies was worth more than
   avoiding one experimental warning on Node 22 (stable in Node 24+).
9. **`bench` prints the cache discount and prefix size alongside the delta.** §8's −62% is a specific
   setup (6k prefix, 90% cache discount); a number without its setup gets transferred to setups where it
   does not hold.
10. **`HttpStore` became `RemoteHarness`.** The App Harness's journal is not shaped like this package's
    `Store`, and pretending it was would have been a broken abstraction. What matters for §M4 —
    "the same app runs locally and against the App Harness with a single config change" — is the `Harness`
    interface, and that is honoured.

## 11. Media: why it lives in the tail, and why it is a tool

`docs/MEDIA.md` is the normative contract; this section is the reasoning behind where the code sits.

**The prefix is a cache key, so media cannot be in it.** One thumbnail in the system prompt makes the
prefix unique per request, and the entire cost argument in §6 evaporates. So an attachment is split in
two: a `# Attachment:` block in the tail (the part that is allowed to vary), and the bytes in a
provider-native field. `buildCachePlan` appends the block and never sees a byte —
`test/media.test.ts` asserts `appPrefixHash` is identical with and without attachments, in the packager
and through the CLI.

**Content parts are additive, not a replacement.** `ChatMessage.content` widened from `string` to
`string | ContentPart[]`, and every adapter emits a plain string when there are no attachments. Making
parts the only representation would have changed the bytes of every existing request — a cache miss for
every app that upgraded, which is the one regression this package must not have.

**Failing closed is a code path, not an error string.** Each provider declares `Provider.media`, and both
adapters run the capability check while building the body, i.e. before `openStream`. An unsupported
modality is `media_unsupported` with the modality and the provider in the message. Audio on Anthropic and
video on both are the cases that exist today; `test/media.test.ts` asserts the request count is `0` for
each.

**Video is a hook because the alternative is a lie.** Nothing in this package can decode a clip, and
bundling ffmpeg would break the zero-dependency rule and the "no native code" promise. So
`frameExtractor(attachment) => Attachment[]` converts a clip into image attachments — once per run, not
once per step — and the clip keeps its tail block so the model knows it exists. Without the hook the run
fails before it starts, which is the honest outcome.

**Generation is a tool because it is a side effect.** It costs money, it cannot be undone, and a resumed
run must not do it twice. So the four media tools are declared in `tools/*.yaml` like any other (the
SDK registers handlers only for names the context declares), run with mode `reconcilable`, and write
their artifact to the caller's `BlobStore` *before* returning. Reconcile reads that record by
`sha256(idempotency key)`, so a process that dies between the provider call and the step record replays
the artifact id instead of paying again — `test/fixtures/media-runner.ts` kills a child inside the
artifact write and the resumed run asserts the provider was called exactly once.

**Two cost numbers, one ceiling.** Media is priced per image, second, minute and 1,000 characters
(`docs/MEDIA.md` §8), which is not a token price and cannot ride on `Pricing`. `RunMetrics` therefore
carries `llmCostUsd`, `mediaCostUsd` and a total `costUsd`, and the loop's budget check compares the sum
against `maxCostUsd`: a run that generates one image under a $0.003 ceiling stops with
`budget_exceeded`, which is what `test/media-tools.test.ts` asserts.

**What is deliberately *not* here.** No transcoding, no frame extraction, no image resizing, no CDN, no
duplex audio, no video with an audio track. `docs/MEDIA.md` §11 lists them as "not in v1" and this
package does not quietly grow them: the mock's video output is a two-frame GIF (a real animation, not a
codec). The Fal adapter is now exercised against the live service by hand (`scripts/live-media.mjs`,
§README media) but not in CI: a job queue that costs money does not belong in a pull request.
