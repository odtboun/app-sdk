# Hosted quickstart — from install to a run on a deployment

Five minutes. You need an App Harness deployment (for example **Leftspin Cloud**, `https://api.leftspinai.com`)
and an app on it; the operator gives you four things:

| What | Looks like | Where it goes |
|---|---|---|
| the deployment URL | `https://api.leftspinai.com` | `hosted.json` |
| the app id | `479f0499-8632-4fd1-b5ae-184aa39847d2` | `hosted.json` |
| the **publishable** key | `pk_live_…` | `hosted.json` — it ships in the app binary, so a file is fine |
| the **secret** key | `sk_live_…` | **never** in a file: `LEFTSPIN_APP_KEY` in your shell |

Two keys, two jobs. The publishable key creates a run **as a user**. The secret key talks to the
control plane — storing provider keys, pushing your context, reading runs, tailing events. A secret
key cannot create a run as a user and a publishable key cannot read the control plane; both facts
show up as errors below.

## 1. Install

```bash
npm i leftspin-sdk
```

Node 22.12+ (CommonJS `require()` needs 22.12; ESM `import` works on 22.6+). No other dependencies, no account, no config file yet.

## 2. Point it at the deployment

```bash
export LEFTSPIN_APP_KEY=sk_live_…          # this shell only; add it to your .env, not to git

leftspin init --api https://api.leftspinai.com \
  --app 479f0499-8632-4fd1-b5ae-184aa39847d2 \
  --app-key "$LEFTSPIN_APP_KEY" \
  --publishable-key pk_live_…
```

`init` proves the URL, the app id and the key before writing anything, then scaffolds the same
`leftspin/` directory a local install gets, plus one file:

```json
// leftspin/hosted.json — the address, never the credential
{
  "api": "https://api.leftspinai.com",
  "app": "479f0499-8632-4fd1-b5ae-184aa39847d2",
  "publishable_key": "pk_live_…"
}
```

The remaining commands find the deployment address and app id there, and the key in
`LEFTSPIN_APP_KEY`. Flags (`--api`, `--app`, `--app-key`) still override. `leftspin/hosted.json` is
all the hosted-only commands need, including `leftspin agent` (below).

## 3. Store your provider key (BYOK)

The deployment never pays for inference. Store the app's own key once — encrypted at rest, never
printed, never returned by any endpoint. `provider set` reads the conventional environment variable
or piped stdin, so the value need not appear in your shell history:

```bash
# Text: OpenRouter — stored as llm_api_key
OPENROUTER_API_KEY=sk-or-… leftspin provider set openrouter
# or: echo "sk-or-…" | leftspin provider set openrouter

# Media: Fal — stored as fal_api_key (the `key_id:key_secret` string)
FAL_KEY=… leftspin provider set fal

# Any other OpenAI-compatible provider configured by the operator:
echo "$GROQ_API_KEY" | leftspin provider set groq     # stored as groq_api_key
```

```bash
leftspin provider list
```

```text
provider keys for app 479f0499-8632-4fd1-b5ae-184aa39847d2 on https://api.leftspinai.com
  fal_api_key           v1  2026-12-18T09:00:00+00:00
  llm_api_key           v1  2026-12-18T09:00:00+00:00
```

Without the relevant key, a call fails closed with a typed `422 model_unsupported` naming the secret
(`secrets/llm_api_key` or `secrets/fal_api_key`) — never an empty-key vendor 401 and never a silent
mock answer. One Fal key can also serve text: put `{"llm":{"provider":"fal"}}` in the app config and
the deployment routes chat to Fal's OpenRouter relay using `fal_api_key`.

## 4. Send your context up

The deployment runs a versioned copy of your `leftspin/` directory, so a run records the exact prompt
that produced it. Pushing is what makes "the answer got worse" answerable.

```bash
leftspin push
```

```text
pushed    1 · active
prefix    2f20ac7786762264 · ~149 tokens
tools     1 inline, 1 declared
```

If you have a local script, `leftspin push --app <id> --secret-key sk_…` works without `hosted.json`.

## 5. Run

```bash
leftspin run "find me a flight to Lisbon"
```

```text
run 9c17aab9-19ac-47cd-ab4e-d5910908c392 · ok · $0.000137
  on https://api.leftspinai.com, app 479f0499-8632-4fd1-b5ae-184aa39847d2
  tail: leftspin runs tail 9c17aab9-19ac-47cd-ab4e-d5910908c392 --app 479f0499-8632-4fd1-b5ae-184aa39847d2
```

That is a real run on the deployment: it has an id, it is journaled, and it outlives your terminal.
A `run` in a directory with `hosted.json` goes to the deployment; `--local` forces the in-process loop
instead, which is what you want when you are editing prompts offline.

### Hosted agent with tools

For a multi-step agent loop, declare tools with their hosted execution fields in
`leftspin/tools/<name>.yaml` — `executor` (`http` or `client`), `endpoint`, `secret`,
`timeout_ms`, `max_result_bytes`, `approval`, `cost_micros` — then `leftspin push` uploads them in
`spec.tools` (the prompt prefix hash still covers only name/description/schema, so changing an
endpoint does not invalidate the cache). Store an HMAC shared secret once with `leftspin provider set`
or `PUT /v1/admin/apps/{id}/secrets/{name}`, and run:

```bash
leftspin agent "book me a flight to Lisbon" --max-rounds 6 --max-tool-calls 16
```

The CLI prints each `tool.call` / `tool.completed` / `tool.failed` event and the final text. Tool
endpoints are HTTPS in production (loopback/private hosts are blocked), verify the
`X-Leftspin-Signature` HMAC, and can be declared `reconcilable` for crash recovery. For tools that
run inside the app (`executor: client`), the run parks in `waiting` and the TypeScript client answers
with `submitToolResult` / `submitToolError`. The full declaration reference, endpoint contract,
signing example, events and limits are in [`AGENT_TOOL_CALLS.md`](AGENT_TOOL_CALLS.md).

## 6. Watch it and read usage

```bash
leftspin runs tail 9c17aab9-19ac-47cd-ab4e-d5910908c392
```

```text
 48  step.completed  {"attempt":1,"step":"llm.complete"}
 51  run.completed   {"cost_micros":137,"duration_ms":533,...}

9c17aab9-19ac-47cd-ab4e-d5910908c392 → completed (51 event(s))
```

`leftspin usage` shows the app's plan, caps and spend for the window, plus the selected end user's
usage and protected-user count. The app block is the whole app; `--user` picks whose user block to
read (default `cli:local`):

```bash
leftspin usage --user user-412
leftspin usage --window day --json
```

```text
app       479f0499-8632-4fd1-b5ae-184aa39847d2 · plan hobby · window month
spend      $0.002500 this month · 3 run(s) this month
storage    2.0 KB / 500.0 MB
user       user-412 · $0.001250 this month · protected users 2
  by unit  llm        token   qty 10 · 1 event(s) · $0.001250
limits     runs_per_month=3000 · runs_per_day_per_user=20 · max_concurrent_runs=1
```

The same events are `GET /v1/runs/{id}` with the user's token, and `GET
/v1/admin/apps/{app}/runs/{id}/events?after=<seq>` with the secret key — which is what `runs tail`
calls.

## 7. Eval against the deployment

```bash
leftspin eval
```

Each case in `leftspin/evals/*.jsonl` becomes a real run on the deployment, and the report carries what
the deployment measured — cost, latency, the tag breakdown, and the failing case with its output.
Point the deployment at a real provider (provider key stored in step 3) before reading an eval
number as a verdict.

## 8. Failure modes, with the messages you will actually see

| Mistake | What you get |
|---|---|
| wrong URL, or nothing listening | `api_unreachable: cannot reach https://api.leftspinai.com (ECONNREFUSED). Is the App Harness running, and is the URL right?` |
| wrong or revoked secret key | `app_key_mismatch: https://api.leftspinai.com rejected the app key (403). Use the sk_ key from the app's claim.` |
| app disabled by the operator | `app_disabled: app 479f… is disabled on https://api.leftspinai.com. Ask the operator to re-enable it; keys and data are untouched.` |
| app id from another deployment | `app_not_found: app 479f… is not on https://api.leftspinai.com (404). Check the id with the operator.` |
| no provider key stored | `422 model_unsupported` naming `PUT https://api.leftspinai.com/v1/admin/apps/<id>/secrets/llm_api_key` (or `fal_api_key`) |
| `run` with no publishable key | `run needs a publishable key — pass --publishable-key pk_…, set LEFTSPIN_PUBLISHABLE_KEY, or re-run \`leftspin init\` with it. The secret key cannot create a run as a user.` |
| `runs tail` / `provider` / `push` with only the publishable key | `needs --app-key sk_… (or LEFTSPIN_APP_KEY). The publishable key cannot read the control plane.` |
| local `run` with no context | `app_context_invalid: cannot read leftspin/app.md: ENOENT … Run \`leftspin init\` to scaffold it.` |

## What stays yours

Your auth, your database of record, your paywall, and the model keys — the deployment holds them, the
app never does. `hosted.json` is the only thing `init` adds, and it is safe to commit: it has no secret
in it.

The next steps are the same whether you run locally or hosted: `leftspin describe` for the packed
prompt and its hashes, `leftspin pending` for media jobs that have not finished, `leftspin runs tail`
for anything you would otherwise open a log viewer for.
