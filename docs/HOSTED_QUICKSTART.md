# Hosted quickstart — from install to a run on a deployment

Five minutes, four commands. You need an App Harness deployment and an app on it; the operator gives
you four things:

| What | Looks like | Where it goes |
|---|---|---|
| the deployment URL | `https://harness.example.com` | `hosted.json` |
| the app id | `479f0499-8632-4fd1-b5ae-184aa39847d2` | `hosted.json` |
| the **publishable** key | `pk_…` | `hosted.json` — it ships in the app binary, so a file is fine |
| the **secret** key | `sk_…` | **never** in a file: `LEFTSPIN_APP_KEY` in your shell |

Two keys, two jobs. The publishable key creates a run **as a user**. The secret key talks to the
control plane — pushing your context, reading runs, tailing events. A secret key cannot create a run as
a user and a publishable key cannot read the control plane; both facts show up as errors below.

## 1. Install

```bash
npm i leftspin-sdk
```

Node 22.6+. No other dependencies, no account, no config file yet.

## 2. Point it at the deployment

```bash
export LEFTSPIN_APP_KEY=sk_…          # this shell only; add it to your .env, not to git

leftspin init --api https://harness.example.com \
  --app 479f0499-8632-4fd1-b5ae-184aa39847d2 \
  --app-key "$LEFTSPIN_APP_KEY" \
  --publishable-key pk_…
```

`init` proves the URL, the app id and the key before writing anything, then scaffolds the same
`leftspin/` directory a local install gets, plus one file:

```json
// leftspin/hosted.json — the address, never the credential
{
  "api": "https://harness.example.com",
  "app": "479f0499-8632-4fd1-b5ae-184aa39847d2",
  "publishable_key": "pk_…"
}
```

```
Hosted
  api        https://harness.example.com
  app        479f0499-8632-4fd1-b5ae-184aa39847d2
  context    leftspin/hosted.json
  so far     0 run(s) on this app
```

## 3. Send your context up

The deployment runs a versioned copy of your `leftspin/` directory, so a run records the exact prompt
that produced it. Pushing is what makes "the answer got worse" answerable.

```bash
leftspin push --app 479f0499-8632-4fd1-b5ae-184aa39847d2
```

```
pushed    1 · active
prefix    2f20ac7786762264 · ~149 tokens
tools     1 inline, 1 declared
```

## 4. Run

```bash
leftspin run "find me a flight to Lisbon"
```

```
run 9c17aab9-19ac-47cd-ab4e-d5910908c392 · ok · $0.000137
  on https://harness.example.com, app 479f0499-8632-4fd1-b5ae-184aa39847d2
  tail: leftspin runs tail 9c17aab9-19ac-47cd-ab4e-d5910908c392 --app 479f0499-8632-4fd1-b5ae-184aa39847d2
```

That is a real run on the deployment: it has an id, it is journaled, and it outlives your terminal.
A `run` in a directory with `hosted.json` goes to the deployment; `--local` forces the in-process loop
instead, which is what you want when you are editing prompts offline.

## 5. Watch it

```bash
leftspin runs tail 9c17aab9-19ac-47cd-ab4e-d5910908c392 \
  --app 479f0499-8632-4fd1-b5ae-184aa39847d2
```

```
 48  step.completed  {"attempt":1,"step":"llm.complete"}
 49  step.started    {"attempt":1,"step":"memory.write"}
 50  step.completed  {"attempt":1,"step":"memory.write"}
 51  run.completed   {"cost_micros":137,"duration_ms":533,...}

9c17aab9-19ac-47cd-ab4e-d5910908c392 → completed (51 event(s))
```

The same events are `GET /v1/runs/{id}` with the user's token, and `GET
/v1/admin/apps/{app}/runs/{id}/events?after=<seq>` with the secret key — which is what `runs tail`
calls. If your operator runs the workbench, the same run is at `/admin/ui/runs/<id>`.

## 6. Eval against the deployment

```bash
leftspin eval
```

Each case in `leftspin/evals/*.jsonl` becomes a real run on the deployment, and the report carries what
the deployment measured — cost, latency, the tag breakdown, and the failing case with its output:

```
  p50 662ms · p95 662ms · $0.000000/run

  tag                 pass    p50     p95     cost/run
  search             0/1     662ms   662ms   $0.000000

  failures:
  #0 find me a flight to Lisbon
      - output missing "Lisbon"
```

With the mock provider on the deployment, every case fails on the canned reply — that is the mock, not
your prompt. Point the deployment at a real provider before you read an eval number as a verdict.

## 7. Failure modes, with the messages you will actually see

| Mistake | What you get |
|---|---|
| wrong URL, or nothing listening | `api_unreachable: cannot reach https://harness.example.com (ECONNREFUSED). Is the App Harness running, and is the URL right?` |
| wrong or revoked secret key | `app_key_mismatch: https://harness.example.com rejected the app key for app 479f… (403). Use the sk_ key printed when the app was created.` |
| app id from another deployment | `app_not_found: app 479f… is not on https://harness.example.com (404). Check the id in \`leftspin apps list\` on the operator's machine.` |
| `run` with no publishable key | `run needs a publishable key — pass --publishable-key pk_…, set LEFTSPIN_PUBLISHABLE_KEY, or re-run \`leftspin init\` with it. The secret key cannot create a run as a user.` |
| `runs tail` with the publishable key | `app_key_mismatch: https://harness.example.com rejected the app key (403).` |
| local `run` with no context | `app_context_invalid: cannot read leftspin/app.md: ENOENT … Run \`leftspin init\` to scaffold it.` |

## What stays yours

Your auth, your database of record, your paywall, and the model keys — the deployment holds them, the
app never does. `hosted.json` is the only thing `init` adds, and it is safe to commit: it has no secret
in it.

The next steps are the same whether you run locally or hosted: `leftspin describe` for the packed
prompt and its hashes, `leftspin pending` for media jobs that have not finished, `leftspin runs tail`
for anything you would otherwise open a log viewer for.
