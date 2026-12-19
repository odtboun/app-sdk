# Changelog

## 0.8.0 — hosted agents and tool calling

**Added**

- Hosted agent / tool calling (`workflow: "agent"`):
  - `RemoteHarness.agent(message, { maxRounds, maxToolCalls, signal, onEvent, idempotencyKey })`
    creates and awaits a bounded model ↔ tool loop; `tool.call` / `tool.completed` / `tool.failed`
    events and the `run.output.{text, tool_calls}` trace are exposed on the result.
  - `submitToolResult(runId, callId, result)` and `submitToolError(runId, callId, message)` answer
    client-executed tools parked in `waiting` (`POST /v1/runs/{id}/tools/{call_id}/result`), with
    `duplicate` surfaced on repeat submissions; `getToolCalls(runId)` returns the journal rows.
  - Tool declarations accept and preserve the hosted fields (`executor`, `endpoint`, `secret`,
    `timeout_ms`, `max_result_bytes`, `approval`, `cost_micros`) with strict fail-closed validation;
    `leftspin push` includes them in `spec.tools`, while the prompt prefix hash still covers only
    name/description/schema. The local loop ignores them and still requires handlers.
  - `leftspin agent "<message>" [--max-rounds] [--max-tool-calls]` — hosted agent CLI path.
  - `docs/AGENT_TOOL_CALLS.md`: declarations, HTTP endpoint contract + HMAC signing, reconcile,
    client tools, events, curl/TypeScript examples, limits and security; README comparison table and
    `docs/HOSTED_QUICKSTART.md` updated.
- Hosted agent and client-tool tests (292 total) against the fake deployment.

## 0.7.0 — the app-side entry (`leftspin-sdk/client`)

**Added**

- `leftspin-sdk/client`: the remote client (`createRemoteHarness`, `RemoteHarness`) is its own export
  path. Its import closure is `errors.js` + `providers/sse.js` only — no `node:*` builtins — so it
  bundles in React Native / Expo without Metro shims. The root entry (`leftspin-sdk`) keeps the local
  loop and stays Node-only.
- `RemoteHarness.getRun(runId)` — the deployment's run record (`{ run, steps, approvals, artifacts,
  side_effects, usage }`), for reading the outcome and pending approvals.
- `RemoteHarness.approve(runId, approvalId, decision, note?)` and `cancel(runId)` — release or stop a
  run whose `run()` ended with status `waiting`.
- `RemoteHarness.wait(runId)` — poll while a run is `queued`/`running`; returns the deployment status
  (`completed`, `failed`, `canceled`, or `waiting` on a gate).
- Tests for the three against the fake deployment.

## 0.6.0 — hosted provider setup, usage, and public-release readiness

**Added**

- `leftspin provider set <provider>`: stores an app-level provider key on the deployment
  (`openrouter` → `llm_api_key`, `fal` → `fal_api_key`, any `<name>` → `<name>_api_key`) via
  `PUT /v1/admin/apps/{id}/secrets/{name}`. The key is read from the conventional env var
  (`OPENROUTER_API_KEY`, `FAL_KEY`, `<NAME>_API_KEY`, `LEFTSPIN_PROVIDER_KEY`) or piped stdin and
  never echoed. `leftspin provider list` shows names and versions only.
- `leftspin usage [--window day|week|month] [--user <external-id>] [--json]`: mints a session with
  the publishable key and prints the app's plan, caps, spend, storage and the selected user's
  usage (`GET /v1/usage`).
- `app_disabled` error code: a suspended app's 403 is surfaced as a non-retryable `HarnessError`,
  not mistaken for a wrong key.
- `test/hosted.test.ts`: behavioural tests for hosted validation, secret put/list, usage, and the
  new CLI commands against a local stub server.

**Fixed**

- `leftspin push` now reads `leftspin/hosted.json` for the API/app and accepts `LEFTSPIN_APP_KEY`
  (or `--app-key`), so the documented `init --api` → `push` flow works without repeating flags.
- `tailRun` maps a 403 `app_disabled` to the non-retryable `app_disabled` error and 401/403 key
  failures to `app_key_mismatch`; hosted CLI tests cover init --api, push, tail, provider, and usage
  against a local stub server (278 tests).
- `docs/HOSTED_QUICKSTART.md` reflects the real CLI: provider keys before the first run, hosted
  `push`, `usage`, and the actual failure messages.
- Release hygiene: tarball ceiling is 700 kB for the 122-file (dist + src + docs + README art) package;
  `package.json` and lockfile both 0.6.0 (`engines.node >=22.12`, author set); docs no longer reference
  paths absent from this repo. README has a cover and loop diagram in `docs/assets/`.

## 0.5.0 — hosted adoption

The SDK could run a loop in your process and could talk to a deployment, but the two did not meet: the
CLI had no hosted path, and three defects meant a hosted run could not succeed even by hand. This
release is the seam.

**Added**

- `leftspin init --api <url> --app <id> --app-key sk_… --publishable-key pk_…`. It proves all three
  before writing anything and scaffolds `leftspin/hosted.json` — the address and the publishable key,
  never the secret. `--app-key` reads `LEFTSPIN_APP_KEY`; `--publishable-key` reads
  `LEFTSPIN_PUBLISHABLE_KEY`.
- `leftspin run` and `leftspin eval` use the deployment when `hosted.json` is present, and the local
  loop otherwise. `--local` forces the local loop in a hosted directory.
- `leftspin runs tail <run-id> --app <id>`: the control plane's paged event log, polled to the terminal
  state.
- `docs/HOSTED_QUICKSTART.md`: install → init → push → run → tail → eval, with the exact message every
  failure produces.
- `examples/before-after/`: the same 40-second media feature built by hand and built on the SDK, against
  one fake vendor, with the line counts counted rather than estimated.

**Fixed — each one broke a hosted run**

- A string run input was posted as `{text}`, but the `chat` workflow reads `{message}`; every hosted run
  failed with `input.message is required` and retried three times before giving up.
- `GET /v1/runs/{id}` answers `{run, steps, artifacts, approvals, usage}`; the client read `status` from
  the envelope, so a completed run was reported as `error` with a zero cost.
- A key that does not match the app is a **403** on the control plane, and only 401 was mapped to
  `app_key_mismatch`.
- `--app-key` and `--publishable-key` were missing from the value-flag set, so they parsed as the
  literal `"true"` and every request carried the wrong key.

No existing export changed shape. `RemoteHarness.run` now sends the field the service reads and parses
both the nested and the flat run body.

Two things in this file matter before an upgrade: **journal schema** and **packing**. Both are
explained in [docs/UPGRADING.md](docs/UPGRADING.md).

## 0.4.0

Renamed: `app-harness` → `leftspin-sdk` (bin `leftspin`), product "App SDK"; the `app-harness`
name now belongs to the hosted service, the App Harness. No API changes.

**Journal schema 2** — unchanged. No migration.

**Packing** — unchanged, so `appPrefixHash` for an unchanged context is byte-identical and this
is not an upgrade that cold-starts the provider cache.

What moves for an integrator: the import specifier (`from "leftspin-sdk"`), the install line,
and the command name (`npx leftspin init`, not `npx app-harness init`). Every export, option,
type and error code is the same; `docs/UPGRADING.md` §1a is the checklist.

## 0.3.0

From the first generative-media integration (an iOS app on fal.ai: image generation and
editing, short video, podcast audio). Their verdict was that the loop and the journal are
excellent and that the media layer could not serve a media app's main path. All four
blockers are fixed here.

**Journal schema 2** — unchanged from 0.2.0. No migration.

**Packing** — unchanged.

Fixed, in the order they cost the integrator time:
- **A queue job had a ~50 s ceiling** (120 polls × 250 ms) that no video model meets. The
  bound is now a wall-clock deadline (`poll.maxWaitMs`, default 600 s) with backoff, and both
  `createHarness({ poll })` and a per-call `invoke({ poll })` reach it — they did not before.
  Measured failures this fixes: 53.7 s, 59.5 s, 71.1 s and 280.1 s video jobs, and a
  46–205 s podcast workflow.
- **No way to submit and return.** `invoke({ wait: false })` journals the vendor's job
  handle and returns; `invoke({ runId })` resumes it from the journal in any process;
  `runStatus(runId)` and `pending()` are the reads; the CLI gained `--detach`, `--run` and
  `pending`.
- **One attachment, no array fields.** `attachments: Attachment[]` and
  `fields.image_url: { name: "image_urls", array: true }`. Sending five references to a
  scalar field is refused, not truncated.
- **The URL seam was unreachable.** `createHarness({ upload })`, with `falStorage()` shipped:
  fal's two-step initiate + presigned PUT, memoised per attachment.
- `budget` now applies to `invoke` and is checked before the submit; `estimate(capability,
  request)` returns the same arithmetic a UI needs.
- `download: "always" | "lazy" | "never"` and `blob(id)`: stop copying 7.3 MB per clip into a
  store the caller never reads.
- `unit: "job"` for custom fal graphs, and `providerCostUsd` on the invoke result when the
  vendor returns a receipt.
- `invokeAll` — one prompt, N media steps, one run, one ceiling, a concurrency cap: the only
  lever a media app gets, and a retry pays only for the items that failed.
- `usage({ since, userId })` — units summed from the journal, because quotas are
  unit-shaped.
- Transport failures name the hop and preserve `cause` (`submit — fetch failed
  (UND_ERR_CONNECT_TIMEOUT)`).
- The mock's video binding is queue-shaped, so submit → pending → resume runs offline and the
  poll path is under CI.
- A returned video shorter than half the requested duration fails at the call
  (`hop: "duration"`) instead of in the player.
- `mockMediaProvider({ latencyMs, failOn })`: timeouts and retries are testable offline.
- `unit: "megapixel"` — 231 of fal's endpoints bill per output megapixel (FLUX at
  $0.003/MP), and the billed quantity is the artifact's own pixels.
- Connect failures retry (3 attempts, exponential backoff) on every hop — a socket that
  never opened cannot double-charge; a response is never retried.
- An artifact chains into the next call: `attachment: { id: artifactId }` gets its bytes
  from the blob store or the journal, so image → image needs no hand-passed url.
- Error messages carry the vendor's body (`result — HTTP 422 {...}`), and every vendor hop
  is named with its `cause` — the blob upload and the lazy download included.
- `scripts/live-media.mjs`: the live verification, ~$0.06, cap-guarded. Every row below was
  measured with it against a real fal account on 2026-11-17.

Docs: the README now says plainly that the speed and cache wins scale with model calls per
action and tokens per call, and that a media app gets parity on speed and value elsewhere; a
media section in `docs/BENCH.md` with the measured parity table.

260 tests (was 234).

## 0.2.0

Everything below came from the first real integration (an iOS app with a local Node backend,
`HARNESS_FEEDBACK.md`). All of it is additive; nothing was removed.

**Journal schema 1 → 2** — upgraded in place when the journal is opened.
- `steps` gains `provider_cost_micro_usd`, `reasoning_tokens`, `tool_calls`.
- `runs` gains `harness_version`, so the journal says which build wrote a run.

**Packing** — unchanged. `appPrefixHash` for an unchanged context is byte-identical to 0.1.0,
so an upgrade does not cold-start the provider cache. Nothing can move into the tail that was
in the prefix: `contract` is tail-only, and a test asserts the prefix hash does not change.

New:
- `ToolCtx.user` — the run's caller, so a per-user tool reads it instead of module state.
- `metrics.providerCostUsd`, `metrics.reasoningTokens`, `StepRecord.providerCostMicroUsd`,
  `StepRecord.reasoningTokens` — the provider's receipt beside the estimate. Absent when the
  provider does not report it, never `0`.
- `contract: { schema, name?, repair?: 0|1, responseFormat? }` on `RunInput` — schema stated in
  the tail, validated, one repair, then `contract_invalid` with the failing paths.
- `responseFormat: { type: "json_schema", … }` passthrough; `Provider.responseFormat`
  capability. Anthropic refuses a `responseFormat` instead of silently dropping it.
- `StepRecord.toolCalls` — the parsed calls a step asked for.
- `RunInput.parentRunId` — a retry as a new run can name the run it continues.

Fixed:
- A tool context had no safe place to find its user; one harness per user was the only
  correct workaround, at the cost of a journal per user.
- A price *table* where a price object was expected produced `NaN`, which reached the journal
  as `NULL` and crashed **after** the model call was paid for. Prices are validated at
  construction now.
- An intent with no step record (the crash window itself) was invisible to resume: the run
  finished `ok` with a dangling intent for a side effect that had already happened. Orphan
  intents are reconciled before the model is asked anything.
- `AnthropicProvider` accepted `responseFormat` and dropped it.
- The sqlite journal did not persist the fields added in this release (schema 1 had no columns
  for them); it does now, and schema-1 files migrate on open.

Docs and examples:
- `examples/crash-resume/` — SIGKILL inside a reconciling tool, then resume; prints
  `charges 1`.
- `docs/BENCH.md`, `docs/UPGRADING.md`, `docs/PUBLISHING.md`.
- README: `json_object` ≠ your shape; the `anyOf` lesson; the SSE split-frame parser.

## 0.1.0

First build. Byte-stable-prefix tool loop, sqlite/memory journals, OpenAI/Anthropic/mock
providers, media in and out, model bindings, the CLI (`init`, `run`, `dev`, `eval`, `bench`,
`push`, `call`, `describe`), a reference backend, and 205 tests.
