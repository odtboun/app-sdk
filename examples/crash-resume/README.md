# Crash, resume, and one charge

A run dies between the journal write and the result write — the dangerous window. The
process is gone, the card was charged, and nothing on disk says so except the *intent*.
Resume reconciles instead of re-running, and the customer is charged once.

```bash
node demo.ts crash      # start a run, charge the card, SIGKILL inside the tool
node demo.ts resume     # same runId: reconcile first
node demo.ts report     # what the journal and the "processor" say
```

Real output:

```
start     run ae6f6e71
  [tool] charged 42 (key 2d46349fc77f…)
  [demo] SIGKILL now — before the tool's result reaches the journal
resume    run ae6f6e71
  [reconcile] the charge already exists — replaying it, not repeating it
result    ok · 1 step(s) · $0.000012
replayed  1 tool result(s) from the journal
journal   examples/crash-resume/data/journal.db
charges   1
  - 42 on key 2d46349fc77f…
verdict   exactly one charge — the crash did not double-bill (run ae6f6e71)
```

## What is actually being proven

The order of writes inside a step is the whole trick:

1. the model's turn is journaled (the step record),
2. **before** the tool runs, the *intent* goes to the journal — tool name, args, and the
   idempotency key,
3. the tool runs (the money moves),
4. the *result* goes to the journal.

A crash can land between any two. Between 2 and 3 the effect never happened, so the
tool runs again. Between 3 and 4 — this demo — the effect happened and the journal does
not know the answer. On resume the harness finds the intent with no result and asks the
tool's `reconcile(key)` before doing anything else:

- it returns a result → that result is journaled and replayed; the tool is not run;
- it returns `undefined` → the effect never landed, the tool runs;
- the tool is `unreconcilable` → the run fails rather than guess.

The idempotency key is `sha256(runId, step, tool, args)` — never the provider's call id,
because a re-issued model call invents a new one. Same run, same step, same tool, same
args ⇒ same key, which is what makes "did this already happen?" a question with an answer.

## Why not just retry?

Because a retry is a second charge unless the vendor can be asked. `reconcile()` is the
vendor's answer: a lookup by idempotency key — a ledger row, a `GET /charges?key=…`, a
`SELECT` on your own `payments` table. If your tool cannot answer that question, declare
`unreconcilable` and the run stops instead of double-billing; the run is then a human's
problem, which is the honest outcome.

## The test that keeps this honest

`test/crash.test.ts` does the same thing with a real child process and `SIGKILL` at both
crash points, for all three modes — that is the proof. This directory is the version a
human can watch.
