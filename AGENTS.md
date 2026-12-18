# AGENTS.md — read this before changing anything

The **App SDK** (`leftspin-sdk`, bin `leftspin`) is a library, not a program: it is imported into
someone's backend. That single fact decides most of the rules below, and the other one is that
`app-harness` now names the hosted service — never this package. The normative glossary lives in the App Harness
repository (`docs/NAMING.md`); if this file and that one disagree, the glossary wins.

## Hard rules

1. **Zero runtime dependencies.** `dependencies` stays `{}`. Providers are `fetch`, the journal is
   `node:sqlite`. A new dependency needs a written reason in the PR and a plan to remove it; the answer
   to "we need a YAML parser" is "we have one, in `src/context/yaml.ts`".
2. **No daemon, no working directory, no global mutable state.** Everything is per call. If a change
   needs a background loop, a watcher, or a module-level cache, it belongs in the App Harness, not here.
3. **Nothing volatile may enter the app prefix.** No clock, no request id, no user id, no
   map-iteration order. `assertPrefixStable` is the guard; `test/packager.test.ts` is the proof.
4. **The step record is written after its tools ran.** Writing it earlier makes a crash look like a
   completed step whose side effects never happened. `ARCHITECTURE.md` §2 has the ordering and §3 the
   four crash windows.
5. **Fail closed.** An unsupported JSON Schema keyword, an unknown tool mode, a declared tool with no
   handler, a handler with neither declaration nor schema — each is a startup error whose message says
   how to fix it. Never a silently ignored field. One deliberate exception: a handler may carry a stale
   `schema`/`description`/`mode` copy, which is **ignored** because the declaration is what the model
   sees and what arguments are validated against — that is one copy instead of two that must agree.
6. **Every behaviour ships with the test that would have caught its absence**, and for anything real
   that test is behavioural — effect counts, hashes, event counts — not a response code.
7. **Do not weaken the honesty sections.** `README.md → "What this cannot do"` and `ARCHITECTURE.md §10`
   (deviations from the SDK design plan kept in the App Harness repository) are part of the product,
   not decoration.

## Run it

```bash
npm install
npm test                     # node --test on the .ts sources; no build step
npm run typecheck            # tsc --noEmit: strict, noUncheckedIndexedAccess
npm run build && npm pack --dry-run
node examples/booking/run.ts "find flights from Istanbul to Lisbon"
node src/cli.ts --dir examples/booking/leftspin describe
node src/cli.ts --dir examples/booking/leftspin push --dry-run   # the spec the App Harness receives
node src/cli.ts --dir examples/booking/leftspin run "generate an image" --image photo.png   # media in
```

All of it must stay green, and it must stay fast (currently ~5s, because everything is local and the
mock provider is deterministic). If `npm test` gets slow, the cause is almost always a new network call
or a real timer.

## Where things live

```
src/types.ts              the public contract — change here first, tests follow
src/util/canonical.ts     canonical JSON, byte normalisation, hashing (the cache depends on this)
src/util/money.ts         the only place money is computed, in integer micro-dollars
src/context/yaml.ts       YAML subset; flow collections included because JSON Schema uses them
src/context/appcontext.ts the leftspin/ directory: app.md, tools/, prompts/, evals/
src/context/packager.ts   prefix assembly; the only place layout is decided
src/loop/harness.ts       the loop: resume, budgets, terminal events, wire-byte sidecar
src/loop/tools.ts         binding checks, idempotency key, timeout, bounded parallelism
src/loop/validate.ts      JSON Schema subset, fails closed
src/store/*.ts            the journal (memory + SQLite, WAL)
src/providers/*.ts        OpenAI-compatible, Anthropic, and a deterministic mock
src/media/*.ts            attachments, capability matrix, PNG/WAV/GIF writers, mock + Fal providers
src/media/bindings.ts     ModelBinding: one executor for any model, sync|queue, field map, result paths
src/media/s3.ts           S3/R2/MinIO blob store, SigV4 by hand (verified against MinIO)
src/remote/client.ts      the same Harness interface against the App Harness
src/eval/*.ts             evals and the benchmark
src/cli.ts                init / run / dev / eval / bench / describe / config / push / call
test/crash.test.ts        real process death — the most important test in the repo
test/providers.test.ts    real sockets, SSE written in 7-byte slices
test/media.test.ts        prefix invariant, exact wire parts, PNG/WAV/GIF decoded by hand-written readers
examples/server/          the reference backend: SSE framing, abort, user id, journal, S3 blobs
examples/crash-resume/    SIGKILL inside a tool, then resume: one charge (see its README)
docs/BENCH.md             how to measure a prefix cache live, what it cannot see, and the media parity table
docs/PUBLISHING.md        the publish checklist (npm name, tarball, licence, smoke test)
docs/UPGRADING.md         what an upgrade touches: package, journal schema, packing, the App Harness
CHANGELOG.md              one entry per release; say 'journal schema' and 'packing' when they move
docs/DEPLOY.md            host rules: long-lived process, writable disk, and the serverless trap
```

## Invariants with tests (do not break these)

| Invariant | Test |
|---|---|
| One prefix hash per app context, across users | `packager.test.ts` |
| A prompt or schema edit changes the hash | `packager.test.ts`, `appcontext.test.ts` |
| Intent on disk before the effect; one effect after a crash | `crash.test.ts` |
| `unreconcilable` + no result ⇒ the run fails, it never re-runs | `crash.test.ts`, `harness.test.ts` |
| The content-derived idempotency key survives a new `callId` | `harness.test.ts` |
| Exactly one `run.end` on every path | `harness.test.ts` |
| Budget is money, checked before a provider call (`maxCostUsd: 0` spends nothing) | `harness.test.ts` |
| Abort reaches the tool, not just the stream | `harness.test.ts` |
| Cached tokens are counted once, per each provider's convention | `providers.test.ts`, `canonical.test.ts` |
| The wire-byte sidecar reproduces the reported hashes | `harness.test.ts` |
| The naive layout never hits the cache and the stable layout does | `eval.test.ts` (via `bench`) |
| An attachment never changes `appPrefixHash` (`docs/MEDIA.md` §10) | `media.test.ts` |
| Bytes never reach the journal, the prefix or an event — ids only | `media.test.ts`, `journal.test.ts` |
| An unsupported modality fails before the fetch, naming modality and provider | `media.test.ts` |
| A resumed run replays the artifact instead of regenerating | `media-tools.test.ts` |
| An attachment name cannot open a new prompt section | `media.test.ts` |
| One copy of each schema: a stale handler copy is ignored, the declaration wins | `harness.test.ts` |
| A tool's user comes from its own run, never from module state | `harness.test.ts` (interleaved runs) |
| A receipt is absent when unreported, never zero | `harness.test.ts` |
| A contract is tail-only (prefix hash unchanged) and costs one repair, never a loop | `contract.test.ts` |
| A provider that cannot honour `response_format` refuses instead of dropping it | `contract.test.ts` |
| A queue job is bounded by a wall-clock deadline, never an attempt count | `bindings.test.ts` |
| `wait: false` journals the vendor handle; a resume in another process never re-submits | `pending.test.ts` |
| A budget is checked against `unit × quantity` before the submit, with the same arithmetic the estimate prints | `bindings.test.ts` |
| Several inputs go into an array field in order; a scalar field refuses them | `bindings.test.ts` |
| `invokeAll` bills and journals per item, and a partial is a run-level `error` | `gallery.test.ts` |
| One upload per attachment, however many calls use it | `upload.test.ts` |
| A vendor with different field names needs config, not code | `bindings.test.ts` (made-up binding) |
| A binding with no credential fails before any request | `bindings.test.ts` |
| `harness.invoke` is journaled once; a resume does not pay twice | `bindings.test.ts` |

## Node and tooling notes

- **Node 22.12+** is required to use the package (`node:sqlite`, CommonJS `require(esm)`); **22.18+** to run the tests from
  source, where TypeScript type stripping is on by default. Relative imports carry the `.ts` extension;
  `tsc` rewrites them to `.js` in `dist/`.
- `erasableSyntaxOnly` is on: **no enums, no namespaces, no parameter properties.** It keeps the
  no-build dev loop working, and it is not negotiable.
- Node 22 prints one `ExperimentalWarning` for `node:sqlite`. That is expected — do not silence
  warnings globally to hide it.
- Do not add a test framework, a bundler, or a linter dependency. `tsc --noEmit` plus `node --test` is
  the whole toolchain, and for a package other people install into their own app, that is a feature.

## Known gaps (do not claim these)

- **Cross-machine durability.** A local run resumes on the same box only. That is the App Harness's job.
- **Multi-tenancy, quotas, fairness.** Single-tenant by construction.
- **Sandboxed code execution.** There is none here, and there will not be one in this package.
- **Proactive runs.** `trigger` is recorded, but nothing schedules or fires a run.
- **Live provider verification in CI.** CI runs the mock and a local HTTP server. `bench --live` and a
  real key are a manual step: do not write "verified against OpenAI/Anthropic" without that run.
- **The remote adapter is tested against the documented contract**, not against a running App Harness.
  If the App Harness's shapes move, `mapEvent` and `metricsFrom` in `src/remote/client.ts` are the two
  places to reconcile.
