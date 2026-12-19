# Hosted agents and tool calling

`workflow: "agent"` runs a bounded, journaled model ↔ tool loop on an App Harness
deployment. The app still owns the tool handlers and credentials; the engine owns the
loop, durability, approvals, per-user isolation, replay and metering.

This document is the SDK side of the contract. The App Harness implementation and its
e2e suite live in the engine repository (`docs/AGENT_TOOL_CALLS.md` there).

## Run one

On a deployment, a single call creates the run, streams its events, and returns the
finished run record:

```ts
import { createRemoteHarness } from "leftspin-sdk/client";

const harness = await createRemoteHarness({
  baseUrl: "https://api.leftspinai.com",
  appKey: "pk_live_…",          // publishable key only; never sk_…
  externalUserId: "user-412",
});

const result = await harness.agent("book me a flight to Lisbon", {
  maxRounds: 6,        // optional, default 6, max 20
  maxToolCalls: 16,    // optional, default 16, max 100
  onEvent: (event) => {
    if (event.t === "tool.call") console.log("calling", event.name, event.args);
    if (event.t === "text.delta") process.stdout.write(event.text);
  },
});

const output = result.output as { text: string; tool_calls: unknown[] };
console.log(output.text);
console.log(output.tool_calls); // the trace: tool, args, status, result/error, idempotency_key
```

The same run by hand:

```bash
curl -sX POST "$API/v1/runs" \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"workflow":"agent","input":{"message":"book me a flight to Lisbon"}}'
```

Or with the CLI when `leftspin/hosted.json` exists (`leftspin init --api …`):

```bash
leftspin agent "book me a flight to Lisbon" --max-rounds 6 --max-tool-calls 16
```

The CLI prints each `tool.call` / `tool.completed` / `tool.failed` event and the final
text. Client-executed tools cannot be answered from the CLI; use the TypeScript client
(`submitToolResult` / `submitToolError`, below).

## Events

The run's SSE stream (`GET /v1/runs/:id/events`) carries engine events. `RemoteHarness`
maps them onto the SDK `Event` union:

| Wire event | SDK event | Payload |
|---|---|---|
| `token` / `message` | `text.delta` | `{ text }` |
| `tool.call` | `tool.call` | `{ id, name, args, callId, executor, mode }` — `id === callId`, `name` is the tool name; `executor` is `http` or `client` |
| `tool.completed` | `tool.completed` | `{ callId, tool, result, costMicros?, reconciled? }` |
| `tool.failed` | `tool.failed` | `{ callId, tool, error }` |
| `model.invoked` | ignored | — |
| `run.waiting` | ends the stream read | A parked run (client tool or approval) is not terminal; the client stops streaming on this event and reads `status` / `getRun` instead of holding the follow stream open |

`GET /v1/runs/{id}` returns `{ run, steps, approvals, artifacts, side_effects, usage,
tool_calls }`. Each `tool_calls` row is:

```json
{
  "call_id": "r0c0:call_abc",
  "tool": "search_flights",
  "args": { "destination": "LIS" },
  "mode": "idempotent",
  "executor": "http",
  "status": "completed",
  "result": { "flights": [] },
  "error": null,
  "round": 0,
  "idx": 0,
  "idempotency_key": "sha256(…)",
  "created_at": "2026-12-20T00:00:00Z",
  "finished_at": "2026-12-20T00:00:01Z"
}
```

`RemoteHarness.getToolCalls(runId)` returns that array typed. The final run output has
`text` plus `tool_calls`, the trace the model's loop produced.

## Declaring tools

Tools live in `leftspin/tools/<name>.yaml` and are uploaded by `leftspin push` in
`spec.tools`, which the deployment runs. Every declaration field:

| Field | Type | Meaning |
|---|---|---|
| `description` | string, required | What the tool does. The model picks by description. |
| `schema` | JSON Schema object, required | Arguments schema; validated before any call. Unsupported keywords fail closed. |
| `mode` | `idempotent` \| `reconcilable` \| `unreconcilable` | Crash-recovery policy (default `idempotent`). |
| `hot` | boolean | Inline the schema in the prefix when over the 8-tool limit. |
| `executor` | `http` (default) \| `client` | Who executes a hosted call: your endpoint or the app. |
| `endpoint` | URL string | HTTPS URL for an `http` tool (required for hosted execution). |
| `secret` | string | Name of an app secret (`app_secrets` row) used as the HMAC shared secret. The value never appears in config, the prefix, the journal or the model context. |
| `timeout_ms` | positive integer | Per-call timeout in milliseconds; hosted clamps differ (`http` up to 60 s, `client` default 300 s). |
| `max_result_bytes` | positive integer | Cap on the JSON result size in bytes. |
| `approval` | boolean \| `"always"` | Gates the call behind a human approval (`true`/`"always"`); rejection is returned to the model as `approval_rejected`. |
| `cost_micros` | non-negative integer | Optional per-call metering price recorded as `kind:"tool", unit:"call"`. |

```yaml
# leftspin/tools/search_flights.yaml
description: Search flights by destination and date.
schema:
  type: object
  properties:
    destination: { type: string }
    date: { type: string }
  required: [destination]
  additionalProperties: false
mode: idempotent            # idempotent | reconcilable | unreconcilable
hot: true                   # inline the schema (up to 8 inline tools in hosted agents)
executor: http              # http (default) | client
endpoint: https://api.example.com/tools/search_flights
secret: tool_signing_key    # app_secrets name; HMAC shared secret, never the value
timeout_ms: 10000
max_result_bytes: 65536
approval: false             # true or "always" parks the run on an approval gate
cost_micros: 0              # optional per-call price in micro-dollars
```

```yaml
# leftspin/tools/read_contacts.yaml — runs inside the app, not on the server
description: Read the user's contacts from the device.
schema:
  type: object
  properties:
    limit: { type: integer, minimum: 1 }
  additionalProperties: false
mode: idempotent
executor: client
timeout_ms: 300000
max_result_bytes: 65536
```

Rules:

- The parser validates every hosted field's type and fails closed naming the field.
- Only `name`, `description` and `schema` enter the prompt prefix. Editing `endpoint`,
  `secret`, `timeout_ms`, `max_result_bytes`, `approval`, `cost_micros` or `executor`
  **does not change `appPrefix.hash`**; it does change the app context `configHash`, so
  the deployment records a new context version when you push.
- The local SDK loop (`leftspin run`, `createHarness`) ignores the hosted execution
  fields. Handlers are still required locally: `tools/<name>.yaml` declares the schema,
  `leftspin.config.ts` supplies `run`/`reconcile`.
- The secret is a *name*. Store its value with `PUT
  /v1/admin/apps/{app}/secrets/{name}`; never put the value in YAML.

## HTTP endpoint contract

For an `executor: http` tool the harness sends `POST <endpoint>` with:

```json
{
  "action": "execute",
  "run_id": "…",
  "call_id": "r0c0:call_…",
  "tool": "search_flights",
  "args": { "destination": "LIS" },
  "idempotency_key": "sha256(canonicalJson({runId,step,tool,args}))",
  "user": { "id": "user-412" }
}
```

Headers:

```text
Idempotency-Key: <idempotency_key>
X-Leftspin-Run-Id: <run_id>
X-Leftspin-Call-Id: <call_id>
X-Leftspin-Tool: <tool>
X-Leftspin-Action: execute | reconcile
X-Leftspin-Timestamp: <unix seconds>
X-Leftspin-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<rawBody>")>
```

`user.id` is the app's external user id for the run. The user's session JWT is never
forwarded. Verify the signature over the **raw** request body before parsing it:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyLeftspinRequest(secret: string, headers: Headers, rawBody: string): boolean {
  const timestamp = headers.get("x-leftspin-timestamp") ?? "";
  const signature = headers.get("x-leftspin-signature") ?? "";
  // Reject stale requests (e.g. outside 5 minutes) in production.
  const now = Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300) return false;

  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

A worked example — body `{"action":"execute"}`, timestamp `1797638400`:

```ts
const rawBody = '{"action":"execute"}';
const timestamp = "1797638400";
const mac = createHmac("sha256", "tool_signing_key_value")
  .update(`${timestamp}.${rawBody}`)
  .digest("hex");
// sha256=4a49a789395f1a626ae43add6b4228daf90963b35b4bf7a95ea9e391321b1699
// X-Leftspin-Signature: sha256=<mac>
```

Your endpoint returns any JSON value (within `max_result_bytes`); a 2xx response becomes
the tool result. Non-2xx responses and transport failures become a model-visible tool
error (`{"error":…}` in a `role:"tool"` message) so the model can explain or choose
another path; the run does not fail. A request-level `tool_invalid` (bad config, blocked
SSRF host, missing secret) fails the run with a typed error.

## Idempotency, reconcile and crash recovery

The intent row is written **before** the endpoint is called. If the worker dies between
intent and result, the next attempt follows the declared `mode`:

| Mode | What happens on recovery |
|---|---|
| `idempotent` | executes again; the endpoint can dedupe on `Idempotency-Key` |
| `reconcilable` | first sends `{"action":"reconcile","run_id","call_id","tool","idempotency_key"}` signed the same way; the endpoint replies `{"found":true,"result":…}` or `{"found":false}`; the result is adopted when found and executed only when not |
| `unreconcilable` | fails the run with `tool_indeterminate`; never executes it twice |

The idempotency key matches the SDK reference:
`sha256(canonicalJson({ runId, step, tool, args }))`, where `step = round * 1000 + index`.
`step` is the call's stable ordinal in the run, not the provider's call id.

```json
// request
{ "action": "reconcile", "run_id": "…", "call_id": "r0c0:call_…", "tool": "cancel_booking", "idempotency_key": "…" }
// endpoint reply when the effect happened
{ "found": true, "result": { "canceled": true } }
// endpoint reply when it did not
{ "found": false }
```

## Client-executed tools

When the model calls a declared tool with `executor: client`, the run parks in
`waiting`, emits `tool.call` with `{call_id, tool, args, executor:"client", mode}` and
waits (default 300 s) for the app to submit the result with the user's bearer token:

```ts
const parked = await harness.agent("find my contacts");
if (parked.status === "waiting") {
  const call = parked.events.find((e) => e.t === "tool.call" && e.executor === "client");
  if (call?.t === "tool.call") {
    try {
      const contacts = await readContactsLocally(call.args);
      const ack = await harness.submitToolResult(parked.runId, call.callId ?? "", contacts);
      console.log(ack.status, ack.duplicate ?? false);
    } catch (err) {
      await harness.submitToolError(parked.runId, call.callId ?? "", (err as Error).message);
    }
    const next = await harness.wait(parked.runId, { timeoutMs: 120_000 });
    console.log(next.status, next.output);
  }
}
```

`submitToolResult(runId, callId, result)` sends `{"result": <JSON>}`;
`submitToolError(runId, callId, message)` sends `{"error": "message"}`. Both return
`{ ok, runId, callId, status?, duplicate? }`.

By hand:

```bash
curl -sX POST "$API/v1/runs/$RUN_ID/tools/$CALL_ID/result" \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"result":{"contacts":["Ada Lovelace"]}}'
# or -d '{"error":"user denied contacts access"}'
```

- First submission returns `{ok:true, run_id, call_id, status:"completed"|"failed"}`.
- Repeating the same submission returns `{ok:true, duplicate:true, call_id}` (with no
  second effect).
- Unknown or foreign calls are `404`; finished calls are `409`; oversized results are
  `400`.
- If the app never answers before the timeout, the call expires and the model sees a
  `tool_expired` tool error; the run continues.
- `harness.getRun(runId)` / `harness.getToolCalls(runId)` show the pending call too.

## Approvals and bounds

- `approval: true` (or `"always"`) creates an approval row, emits `run.needs_input`,
  parks the run (`status: "waiting"`), and resumes on
  `RemoteHarness.approve(runId, approvalId)` (`POST /v1/runs/:id/approve`). The pending
  id is in `getRun(runId).approvals`. A rejection does not execute the tool and is
  returned to the model as `approval_rejected`.
- `input.max_rounds` (default 6, max 20), `input.max_tool_calls` (default 16, max 100),
  or `config.agent.*`. Limits are checked before execution; exceeding them fails the run
  with `tool_loop_exceeded`.
- Multiple safe HTTP calls in one model round execute concurrently. Calls that need
  approval, client execution, or argument repair take the sequential path.
- `cost_micros` is recorded in `usage_records` (`kind:"tool"`, `unit:"call"`).

## Limits and security

- **Secrets are references.** `secret:` names an `app_secrets` row resolved at call
  time; the raw value is never sent in the declaration, journal, events, run view or
  model context.
- **SSRF.** HTTPS is required in production (HTTP is accepted only outside production);
  loopback, private, link-local and metadata addresses are blocked; redirects are not
  followed; response bytes are capped by `max_result_bytes`.
- **Up to 8 inline tools** per hosted agent. More than 8 declarations requires `hot: true` on the
  schemas to inline; an unsupported JSON Schema keyword fails closed rather than being silently
  unchecked. Tool declarations are validated before a run is queued.
- **Cache.** Tool schemas ride in the app prefix and are part of `app_prefix_hash`; tool
  results are appended as `role:"tool"` tail messages. A schema edit invalidates the
  cache; a tool result never does.
- **No arbitrary code execution.** Expose sandboxed work as an HTTP tool backed by your
  own service, or as a client tool that runs inside the app.
- **Isolation.** Every tool query runs inside the tenant-scoped transaction; tool calls
  are per-user and cascade with the run/app erasure.
