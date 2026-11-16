# The example backend

The smallest service a mobile app can talk to, with App Harness inside.

```bash
node server.mjs                 # :8080, mock provider, no key, no config
```

- `POST /chat` — `{ "message": "…" }` + an `x-user-id` header. Streams SSE:
  `event: delta` per token, then `event: done` with the run id, cost and cache counters.
  `event: error` with a code when something fails.
- `GET /health` — cheap, outside the loop.

What it demonstrates, and what a wrapper written by hand usually gets wrong:

| | here |
|---|---|
| SSE framing + `x-accel-buffering: no` | so a proxy does not turn a stream into a slow request |
| `req.on("close") → abort` | money and the tool stop when the app goes away |
| user id from a verified session | the isolation/memory boundary; the harness has no auth of its own |
| journal at `DATA_DIR/journal.db` | kill the process, send the next request, the run resumes |
| blobs on S3 when `S3_BUCKET` is set | generated media survives a redeploy |

`leftspin/tools/search.yaml` is the tool declaration; `server.mjs` supplies only the handler,
because the declaration is the single copy of the schema.

Before deploying this anywhere, read [`docs/DEPLOY.md`](../../docs/DEPLOY.md) — the host has to
be a long-lived process with a writable disk.
