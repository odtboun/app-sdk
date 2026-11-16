# Changelog

Two things in this file matter before an upgrade: **journal schema** and **packing**. Both are
explained in [docs/UPGRADING.md](docs/UPGRADING.md).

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
