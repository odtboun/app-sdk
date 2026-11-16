#!/usr/bin/env node
/**
 * The smallest backend an app can actually talk to, with App Harness inside.
 *
 *   npm i app-harness
 *   node server.mjs          # then POST /chat, open the SSE stream
 *
 * What this file is: the glue you would otherwise write yourself — HTTP in, SSE out,
 * a user id from the caller, an abort when the app goes away, and a journal on disk
 * so a crash mid-run resumes instead of repeating a side effect.
 *
 * Routes: POST /chat (streamed text), POST /extract (the same run with a `contract`,
 * so the answer is a validated object), GET /health.
 *
 * What it is not: production auth (that is your app's existing auth — the harness
 * only needs a stable user id), rate limiting, or TLS. Put it behind your platform's
 * ingress, or point the app at the runtime and delete this file entirely.
 *
 * Env:
 *   PORT              default 8080
 *   DATA_DIR          journal + blobs on disk (default ./data)
 *   OPENAI_API_KEY / ANTHROPIC_API_KEY   absent = deterministic mock provider
 *   S3_BUCKET         store media in S3/R2/MinIO instead of the local disk
 *   S3_ENDPOINT, S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 */
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  anthropicProvider,
  createHarness,
  directoryBlobStore,
  mockProvider,
  openAICompatibleProvider,
  s3BlobStore,
  sqliteStore,
} from "app-harness";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ?? join(here, "data");
mkdirSync(dataDir, { recursive: true });

const provider = process.env.OPENAI_API_KEY
  ? openAICompatibleProvider({ apiKey: process.env.OPENAI_API_KEY })
  : process.env.ANTHROPIC_API_KEY
    ? anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY })
    : mockProvider();

/**
 * Media must not live on an ephemeral filesystem: a redeploy deletes every image the
 * app generated. If a bucket is configured, use it; otherwise accept local disk for
 * development and say so at boot.
 */
const blobs = process.env.S3_BUCKET !== undefined
  ? s3BlobStore({
      bucket: process.env.S3_BUCKET,
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION,
      prefix: "media/",
    })
  : directoryBlobStore(join(dataDir, "blobs"));

/**
 * Handlers carry behaviour only. `description`, `schema` and `mode` live in
 * `leftspin/tools/*.yaml` — one copy of each schema, the declaration, which is also
 * what arguments are validated against.
 */
const tools = [
  {
    name: "search",
    async run(args) {
      const { query } = args;
      return { results: [{ title: `Item matching "${query}"`, price_eur: 19, in_stock: true }] };
    },
  },
];

const harness = await createHarness({
  context: join(here, "leftspin"),
  provider,
  tools,
  // A real journal: kill this process mid-run and it resumes on the next request
  // with the same runId rather than redoing the work.
  store: sqliteStore({ path: join(dataDir, "journal.db") }),
  blobs,
});

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, provider: provider.name ?? "mock" }));
    return;
  }
  const path = (req.url ?? "").split("?")[0];
  if (req.method !== "POST" || (path !== "/chat" && path !== "/extract")) {
    res.writeHead(404).end();
    return;
  }

  let raw = "";
  for await (const chunk of req) raw += chunk;

  let body;
  try {
    body = raw === "" ? {} : JSON.parse(raw);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "body is not JSON" }));
    return;
  }

  // Your auth goes here. The harness has none on purpose; what it needs is a stable
  // user id, because that is the isolation and memory boundary.
  const userId = req.headers["x-user-id"] ?? body.userId;
  if (typeof body.message !== "string" || typeof userId !== "string") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "send { message } and an x-user-id header" }));
    return;
  }

  // The app closed the tab or backgrounded: stop spending immediately.
  const abort = new AbortController();
  req.on("close", () => abort.abort());

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    // Without this a proxy may buffer the stream, which looks like a slow model.
    "x-accel-buffering": "no",
  });

  try {
    // `/extract` asks for a shape. `responseFormat: {type:"json_object"}` would only
    // promise parseable JSON — a contract states the schema, validates the answer and
    // spends one repair, so the app can decode fields instead of guessing keys.
    const contract = path === "/extract"
      ? {
          name: "product",
          schema: {
            type: "object",
            properties: {
              title: { type: "string" },
              price_eur: { type: "number" },
              in_stock: { type: "boolean" },
            },
            required: ["title", "price_eur", "in_stock"],
            additionalProperties: false,
          },
        }
      : undefined;

    const result = await harness.run(
      { input: body.message, user: { id: userId }, ...(contract === undefined ? {} : { contract }) },
      {
        signal: abort.signal,
        onEvent: (event) => {
          if (event.t === "text.delta") sse(res, "delta", { text: event.text });
        },
      },
    );
    sse(res, "done", {
      runId: result.runId,
      status: result.status,
      ...(contract === undefined ? {} : { output: result.output }),
      costUsd: result.metrics.costUsd,
      steps: result.metrics.steps,
      tokensIn: result.metrics.tokensIn,
      cacheReadTokens: result.metrics.cacheReadTokens,
      appPrefixHash: result.metrics.appPrefixHash,
    });
  } catch (error) {
    sse(res, "error", { code: error?.code ?? "internal", message: error?.message ?? String(error) });
  } finally {
    res.end();
  }
});

server.listen(Number(process.env.PORT ?? 8080), () => {
  console.log(`app-harness example backend on :${String(process.env.PORT ?? 8080)}`);
  if (process.env.S3_BUCKET === undefined) {
    console.log("media: local disk (set S3_BUCKET for anything that redeploys)");
  }
});

// Finish the run in flight before exiting: the journal is only useful if it is written.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
