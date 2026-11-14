# @leftspin/harness

A **byte-stable-prefix tool loop** for mobile AI features. A library, not a program: import the loop
into your own backend — an Express handler, a Lambda, a worker — and it assembles your app's context
as a cacheable prefix, runs a bounded tool loop, streams, journals every step, and reports TTFT,
cache hits and cost per run.

No account, no network, no daemon, no working directory. Zero runtime dependencies.

```bash
npm i @leftspin/harness
npx leftspin init
npx leftspin run "find flights from Istanbul to Lisbon"
```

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

## In your own backend

```ts
import { createHarness, openAICompatibleProvider, sqliteStore } from "@leftspin/harness";
import config from "./leftspin.config.ts";

const harness = await createHarness({
  context: "./leftspin",                            // your prompt, tools and evals, in git
  provider: openAICompatibleProvider({ apiKey: process.env.OPENAI_API_KEY! }),
  tools: config.tools,                              // your handlers
  store: sqliteStore({ path: "./leftspin/data/journal.db" }),
});

app.post("/chat", async (req, res) => {
  const result = await harness.run(
    { input: req.body.message, user: { id: req.user.id } },
    { onEvent: (event) => event.t === "text.delta" && res.write(event.text) },
  );
  res.end(JSON.stringify({ runId: result.runId, cost: result.metrics.costUsd }));
});
```

Swap `openAICompatibleProvider` for `anthropicProvider` and nothing else moves. Point it at a runtime
with `createRemoteHarness` and nothing else moves either — that is the whole migration story.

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

## Tools and the three modes of a side effect

A declaration is what the model sees; a handler is what runs. If they disagree the harness refuses to
start — a model calling a tool whose schema says one thing while the handler reads another is how an
app ships a button that silently does nothing.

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
      // ctx.idempotencyKey is stable across replays: pass it to your API as a
      // dedup header and a retry collapses server-side.
      return await chargeCard(args.flight_id, ctx.idempotencyKey);
    },
  }],
};
```

The mode is the crash-recovery policy, and the harness refuses to guess:

| Mode | Meaning | On resume after a crash |
|---|---|---|
| `idempotent` | running it twice is harmless | re-executed |
| `reconcilable` | you can ask "did my key land?" | `reconcile(key)` first; re-executed only if it says no |
| `unreconcilable` | neither of the above | the run **fails** with `tool_indeterminate` |

The idempotency key is `sha256(runId, step, tool, args)` — derived from what the call *is*, not from
the provider's call id. A model re-issued after a crash invents a new call id; keying on it would make
the key useless exactly when it matters.

## What a run reports

```ts
{
  runId, status, output,
  metrics: { ttftMs, steps, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens, costUsd,
             appPrefixHash, userBlockHash, prefixTokensEst, shape },
  events, steps,
}
```

`shape` (`extract | media | converse | plan | research | transact | ui | batch`) is recorded so cost and
latency can be attributed per workload later, without the loop special-casing any vertical.

Every run also ends with a terminal event, always exactly one:

```ts
{ t: "run.end", status: "ok" | "error" | "aborted" | "waiting", reason?, output? }
```

A run that dies without one leaves a client waiting forever, so that invariant has its own test.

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

**Read the delta, not a headline.** The saving is bounded by two things: how much your provider
discounts cached input, and how big the prefix is. A 50% cache discount (OpenAI-style) at a 300-token
prefix gives about −40%; 90% (Anthropic-style) at a 6k-token prefix is where −62% comes from. `bench`
prints the discount it measured so the number is never transferred to a setup it does not describe.
`--live` runs the same table against a real API. With the mock provider the usage is *simulated* and
the report says so.

## Running against a runtime (durability you cannot get on a laptop)

The same interface, one config change:

```ts
import { createRemoteHarness } from "@leftspin/harness";

const harness = await createRemoteHarness({
  baseUrl: "https://your-runtime.example.com",
  appKey: process.env.LEFTSPIN_APP_KEY!,     // publishable key — this runs on a client
  externalUserId: user.id,
});
```

Wire contract: `POST /v1/session` → `POST /v1/runs` → SSE `GET /v1/runs/:id/events`, with the terminal
status read from `GET /v1/runs/:id` (the resource is authoritative; inferring "did it finish" from
event names breaks the first time the server adds one).

### Shipping the context to a runtime

`leftspin/` is the source of truth on your side, so the runtime takes a normalised snapshot of it rather
than reading your files:

```bash
npx leftspin push --api https://your-runtime.example.com \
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
  That is what a runtime's Postgres journal is for.
- **Serve many tenants safely.** The harness is single-tenant by construction; isolation, quotas and
  fairness belong to whatever is running it.
- **Run untrusted code.** There is no sandbox here, and there will not be one. A `compute` tool is a
  tool you write against whatever provider you trust.
- **Learn across users.** The outcome loop needs volume and cross-run data.
- **Compact a 200k-token context.** Not the workload: a mobile request is a bounded prefix plus one
  user turn, and the lever is caching, not compaction.
- **Push to a device.** Delivered by the app or the runtime, never by a library in the request path.

## Requirements and defaults

- **Node 22.6+** to use the package (`node:sqlite`). Running the tests from source needs **22.18+**,
  where TypeScript type stripping is on by default (or pass `--experimental-strip-types`). There is no
  build step in the dev loop, which is why `node --test` reads the `.ts` sources directly. Node 22 prints
  one `ExperimentalWarning` for `node:sqlite`; Node 24+ ships it stable.
- **Zero runtime dependencies.** `dependencies` is `{}` — providers are `fetch`, the journal is
  `node:sqlite`.
- Limits: `maxSteps` 6, `maxCostUsd` 0.25, tool timeout 10s, 4 parallel tool calls per step, a 4k-char
  user block. All override per harness or per run.
- JSON Schema is a documented subset that **fails closed**: a keyword the validator cannot enforce is a
  config error at startup, never a silently ignored field.

## Commands

```bash
leftspin init [dir]           # scaffold leftspin/ (never overwrites a prompt)
leftspin run "<input>"        # one run, streamed, then a metrics line
leftspin dev                  # interactive loop
leftspin eval [name…]         # golden cases, per-tag pass rate, p50/p95, cost/run
leftspin bench [--live]       # two prompt layouts, measured
leftspin describe             # the context, its hashes, tools and their modes
leftspin config               # resolved provider, model, paths
leftspin push                 # upload the context to a runtime as a new version
```

Flags: `--dir`, `--provider`, `--model`, `--api-key`, `--base-url`, `--journal`, `--user`, `--playbook`,
`--shape`, `--max-steps`, `--max-cost`, `--iterations`, `--live`, `--json`, `-q`; `push` adds `--api`,
`--app`, `--secret-key`, `--dry-run`. `leftspin help` for the full text.

Env: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `LEFTSPIN_PROVIDER`, `LEFTSPIN_MODEL`,
`LEFTSPIN_API_KEY`, `LEFTSPIN_API`, `LEFTSPIN_SECRET_KEY`. A `.env` in the working directory is read if
present.

## From source

```bash
git clone https://github.com/odtboun/leftspin-harness && cd leftspin-harness
npm install
npm test                                   # node --test, no build step
node examples/booking/run.ts "find flights from Istanbul to Lisbon"
npm run build && npm pack --dry-run        # 100 kB tarball, MIT
```

`ARCHITECTURE.md` explains the write ordering, the crash windows and why the idempotency key is derived
from content. `AGENTS.md` is the entry point for a coding agent — the hard rules, the invariants that
have tests, and the list of things it must not claim.

## Licence

MIT.
