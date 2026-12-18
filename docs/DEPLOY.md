# Deploying your own backend with the App SDK

Two ways to give a mobile app an AI backend, and the host rules that decide whether
the guarantees survive contact with production.

---

## 0. Pick a path first

| | **With the App Harness (recommended for most apps)** | **Without it: your own service** |
|---|---|---|
| What you write | nothing backend-shaped — the App Harness *is* the backend | a service, like `examples/server/server.mjs` |
| Setup | deploy one container, create an app, `leftspin push` your `leftspin/` | `npm i leftspin-sdk`, deploy your Node app |
| The app talks to | the App Harness (`POST /v1/session`, `POST /v1/runs`, SSE) | your service (`POST /chat`) |
| SDK | Swift and TypeScript ship today | your own client code — it is HTTP |
| Durability, isolation, quotas, metering, replay | included, tested (39 + 16 + 72 checks) | your job: the journal is local SQLite, isolation is your user id |
| Cost | per run, metered by the App Harness | infra + provider tokens |
| Model calls your app's API (tool calls) | **not yet** — this is the reason to pick the other column | yes, that is what the SDK does |
| When to choose | chat, photo → text, image/audio in and out, no tools | the loop must call *your* API mid-run |

Both paths share the same `leftspin/` context directory and the same raised prefix-cache
design, so this is a deployment decision, not a rewrite: the SDK can later point at
the App Harness (`createRemoteHarness`) without touching the prompt, the tools or the app's UI.

---

## 1. The host must be a long-lived process with a writable disk

This is the whole section. The App SDK journals every step to SQLite before it does the
step, which is what makes a crash resumable and a side effect happen once. Put that
journal on a filesystem that disappears and everything still *appears* to work — you
just lose the guarantees silently, which is worse than an outage.

| Host | Works | Notes |
|---|---|---|
| Fly.io, Render, Railway, a VPS, Kubernetes with a volume | **yes** | one instance, a persistent volume mounted at `DATA_DIR` |
| Docker anywhere | **yes** | `docker run -v app-data:/data -e DATA_DIR=/data` |
| AWS ECS / Fargate with EFS, Google Cloud Run with a volume | **yes** | same rule: the volume outlives the container |
| AWS Lambda, Vercel functions, Netlify functions | **no, not as-is** | `/tmp` is per-invocation. The journal is lost between calls, so resume and exactly-once stop being true. Fixing it means implementing `Store` against a shared database — real work, not a flag |
| Cloudflare Workers / Deno Deploy / edge runtimes | **no** | `node:sqlite` does not exist there. The App SDK needs Node |
| Multiple replicas sharing one volume | **no** | SQLite has one writer. Run **one** instance; scale by giving each app its own service, or use the App Harness |

Rule of thumb: if the process can be killed and restarted without losing a file it wrote,
the App SDK is safe there.

## 2. Node version

- `>= 22.12` for the package (`node:sqlite` + `require(esm)`).
- `>= 22.18` if your handlers or context stay in `.ts` at runtime (type stripping is on by
  default there). Below that, compile with `tsc`/`esbuild` first — the example server uses
  `.mjs` for exactly this reason.
- Node 22 prints one `ExperimentalWarning` for SQLite. Node 24+ is silent.

## 3. Configure it with env, not code

```bash
PORT=8080
DATA_DIR=/data                      # journal + local blobs; must be persistent
OPENAI_API_KEY=...                  # or ANTHROPIC_API_KEY; absent = deterministic mock
# media in production: never the container disk
S3_BUCKET=app-media
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com   # omit for AWS S3
S3_REGION=auto
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

`examples/server/server.mjs` reads all of these and falls back to the mock provider and a
local directory, so `node server.mjs` works with no configuration at all.

## 4. Media must not live on the container

Generated images, audio and clips are written through a `BlobStore`. `directoryBlobStore`
is for development; a redeploy deletes its contents, which shows up as broken images in
the app a week later.

`s3BlobStore` (exported from `leftspin-sdk`) speaks S3, R2, B2 and MinIO, signed by hand
(SigV4 over `node:crypto`, no SDK). It was verified against a real S3-compatible server:
put, get, and a missing key returning `undefined` rather than throwing.

```ts
import { createHarness, s3BlobStore, sqliteStore } from "leftspin-sdk";

const harness = await createHarness({
  context: "./leftspin",
  provider,
  tools,
  store: sqliteStore({ path: "/data/journal.db" }),
  blobs: s3BlobStore({ bucket: "app-media", prefix: "media/" }), // credentials from env
});
```

## 5. The three things a wrapper always forgets

`examples/server/server.mjs` is the reference for all three.

1. **SSE framing and buffering.** `content-type: text/event-stream`, `cache-control:
   no-cache`, and `x-accel-buffering: no`. Without the last one a proxy buffers the
   stream and the app looks like it is waiting for a slow model.
2. **Abort on disconnect.** `req.on("close", () => abort.abort())` and pass `signal`. Money
   stops when the app goes away, and the tool call stops too.
3. **A stable user id.** The SDK has no auth by design. It takes `user.id` — that is the
   isolation, memory and metering boundary. Verify the caller's token with your existing
   auth and pass your own user id; never a client-supplied string.

## 6. Operations

- **Health**: `GET /health`, cheap and outside the loop (the example has one).
- **Shutdown**: on `SIGTERM`, stop accepting, let the run in flight finish, then exit. A
  killed mid-step run is recoverable — that is the point of the journal — but a clean
  exit costs less.
- **Logs**: one line per run with `runId`, `status`, `costUsd`, `steps`,
  `cacheReadTokens` is enough to answer "why was the bill high" without a tracing stack.
- **Provider keys** live only in the server environment. The app never sees one; that is
  the entire reason the App Harness and this pattern exist.

## 7. Before you ship, check

- [ ] `DATA_DIR` is on a volume that survives a redeploy (kill the process, restart, run again — the journal should still have the previous run).
- [ ] `S3_BUCKET` is set if the app generates or receives media.
- [ ] The provider key is an environment secret, not in the repo or the app.
- [ ] The bound is set: `maxCostUsd` per run and your own per-user quota, so one user cannot spend the month.
- [ ] The app sends `x-user-id` from a verified session, not from a text field.
- [ ] One replica, not two.
- [ ] `npm i leftspin-sdk` resolves (the package is ready to publish; see `docs/PUBLISHING.md`).
