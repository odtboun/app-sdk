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
2. `userBlock` — frozen at run start. Mutating it mid-run would invalidate the prefix, so the harness
   never does; a new day, a new session or an explicit refresh is what changes it.

The prefix must be a pure function of the app context. `assertPrefixStable` refuses CR, trailing
whitespace and a trailing newline before the bytes are hashed, and `test/packager.test.ts` asserts
that 100 runs across different users produce one hash and that no user id, timestamp or request id
can appear in it.

## 7. Concurrency and state

- **No module state.** Two harnesses in one process share nothing. The mock provider's prefix cache is
  per instance for exactly this reason.
- **One writer per run.** The journal assumes a single run owner; `node:sqlite` in WAL mode gives
  concurrent readers and one writer per process, with `busy_timeout` for the multi-process case.
- **Bounded parallelism inside a step.** Tool calls in one step are independent by construction, but
  they share a rate limit and a wallet, so at most `maxConcurrentTools` (default 4) run at once.
- **No queue, no scheduler.** Runs are independent; serialising per `(app, user)` is the runtime's job,
  because a library cannot hold a lock that outlives its process.

## 8. Durability, stated honestly

`synchronous = NORMAL` with WAL: a process crash loses nothing, a power cut can lose the last
transaction. If you need the stronger guarantee it is one pragma away and it costs a write per step.

Local runs resume from SQLite **on the same machine**. Nothing survives the machine. That is the line
between this package and a runtime, and it is deliberate: cross-machine durability means leases,
fencing and a shared journal, which is a different product with a different failure surface.

## 9. Deliberately absent

| Not here | Why | Where it belongs |
|---|---|---|
| Sandbox / code execution | a library that ships a shell becomes a security product | the app, or a `compute` tool against a provider it trusts |
| Multi-tenancy, quotas, fairness | needs a shared journal and a scheduler | the runtime |
| Context compaction | the workload is a bounded prefix plus one user turn | nowhere — the lever is caching |
| Plugins / tool marketplace | the maintenance bill without the community | nowhere in v1 |
| Retries of a whole run | the journal, not a supervisor, decides what to redo | the caller: `run({ runId })` |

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
10. **`HttpStore` became `RemoteHarness`.** The runtime's journal is not shaped like this package's
    `Store`, and pretending it was would have been a broken abstraction. What matters for §M4 —
    "the same app runs locally and against the runtime with a single config change" — is the `Harness`
    interface, and that is honoured.
