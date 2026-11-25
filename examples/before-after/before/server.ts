/**
 * The app's backend for one feature: ask for a video, track it, collect it.
 *
 *   node examples/before-after/before/server.ts
 *
 * The vendor needs ~40 seconds, which is longer than any mobile request, so this
 * is three endpoints and a webhook: submit, poll, receive, download. Nothing is
 * held in memory between requests — every handler reads SQLite — so a second
 * process can serve the collect request that the first one started.
 *
 *   POST /generate              {prompt} -> 202 {jobId}
 *   GET  /generate/:id          -> {status, progress, resultUrl}
 *   GET  /result/:id.mp4        -> the bytes, once stored
 *   POST /webhooks/vendor       -> signed completion notice
 */
import { randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";

import { appPort, previousWebhookSecret, providerKey, providerUrl, webhookSecret } from "../config.ts";
import { Jobs, defaultDbPath, type Job } from "./jobs.ts";
import { fetchWithRetry } from "./retry.ts";
import { verifyWebhook } from "./webhook.ts";

const MAX_BODY_BYTES = 64 * 1024;
const BODY_LIMIT_BYTES = 1_000_000;

interface Context {
  jobs: Jobs;
  baseUrl: string;
  resultsDir: string;
}

interface StatusView {
  status: string;
  progress: number;
  resultUrl: string | null;
  attempts: number;
  vendorRequestId: string | null;
  finishedVia: string | null;
  error: string | null;
}

function log(line: string): void {
  process.stderr.write(`${line}\n`);
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage, limit: number = BODY_LIMIT_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        reject(new Error(`request body over ${String(limit)} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * The vendor is called once. A retry here is not free: `/queue` takes no
 * idempotency key, so a POST that timed out after the vendor accepted it would
 * start — and bill — a second render. Retrying is the client's decision, made
 * against a job id it already holds.
 */
async function submit(
  prompt: string,
  webhookUrl: string,
): Promise<{ requestId: string; statusUrl: string; responseUrl: string }> {
  const res = await fetch(`${providerUrl}/queue`, {
    method: "POST",
    headers: { authorization: `Key ${providerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt, webhook_url: webhookUrl }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /queue answered ${String(res.status)}: ${text.slice(0, 200)}`);

  const parsed = JSON.parse(text) as { request_id: string; status_url: string; response_url: string };
  if (typeof parsed.request_id !== "string") throw new Error("POST /queue returned no request_id");
  return { requestId: parsed.request_id, statusUrl: parsed.status_url, responseUrl: parsed.response_url };
}

/**
 * The vendor scopes every call to the key, including reads of a job it already
 * accepted.
 */
const vendorAuth = { authorization: `Key ${providerKey}` };

/**
 * Download the artifact once and keep it. The vendor's file URL is not storage:
 * it is not ours, it is not signed, and it will not be there next month.
 */
async function storeResult(ctx: Context, job: Job, vendorUrl: string, via: string): Promise<number> {
  const res = await fetchWithRetry(vendorUrl, { headers: vendorAuth }, { attempts: 3, timeoutMs: 15_000 });
  if (!res.ok) throw new Error(`GET ${vendorUrl} failed with ${String(res.status)}`);

  const bytes = Buffer.from(await res.arrayBuffer());
  const path = join(ctx.resultsDir, `${job.id}.mp4`);
  writeFileSync(path, bytes);
  ctx.jobs.complete(job.id, {
    resultUrl: `${ctx.baseUrl}/result/${job.id}.mp4`,
    blobPath: path,
    bytes: bytes.length,
    via,
  });
  log(`  stored ${String(bytes.length)} bytes for ${job.id.slice(0, 8)} via ${via}`);
  return bytes.length;
}

/**
 * The polling path. It is also the repair path: if the webhook was missed, or
 * arrived while the process was restarting, the next poll finds the job done at
 * the vendor and finishes it here.
 */
async function refresh(ctx: Context, job: Job): Promise<Job> {
  if (job.status === "completed" || job.status === "failed") return job;
  if (job.statusUrl === null || job.responseUrl === null) return job;

  const res = await fetchWithRetry(job.statusUrl, { headers: vendorAuth }, { attempts: 3, timeoutMs: 10_000 });
  if (res.status === 404) {
    ctx.jobs.fail(job.id, "the vendor no longer knows this request");
    return ctx.jobs.get(job.id) ?? job;
  }
  if (!res.ok) throw new Error(`GET ${job.statusUrl} failed with ${String(res.status)}`);

  const state = (await res.json()) as { status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED"; progress?: number };
  const progress = typeof state.progress === "number" ? state.progress : 0;
  const current = ctx.jobs.recordPoll(job.id, {
    status: state.status === "IN_QUEUE" ? "queued" : "running",
    progress,
  });

  if (state.status !== "COMPLETED") return current;

  const result = await fetchWithRetry(job.responseUrl, { headers: vendorAuth }, { attempts: 3, timeoutMs: 10_000 });
  if (result.status !== 200) return current; // 202: the vendor's own status is a beat behind
  const payload = (await result.json()) as { video?: { url?: string } };
  const url = payload.video?.url;
  if (url === undefined) throw new Error("vendor result carried no video.url");

  await storeResult(ctx, current, url, "poll");
  return ctx.jobs.get(job.id) ?? current;
}

function view(job: Job): StatusView {
  return {
    status: job.status,
    progress: Number(job.progress.toFixed(3)),
    resultUrl: job.resultUrl,
    attempts: job.attempts,
    vendorRequestId: job.providerRequestId,
    finishedVia: job.finishedVia,
    error: job.error,
  };
}

async function generate(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let input: { prompt?: unknown };
  try {
    input = JSON.parse(raw.toString("utf8")) as { prompt?: unknown };
  } catch {
    return json(res, 400, { error: "body must be JSON" });
  }
  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    return json(res, 400, { error: "prompt is required" });
  }

  const id = randomUUID();
  ctx.jobs.create(id);
  try {
    const submitted = await submit(prompt, `${ctx.baseUrl}/webhooks/vendor`);
    ctx.jobs.submitted(id, submitted);
    log(`submitted ${id.slice(0, 8)} as ${submitted.requestId.slice(0, 8)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.jobs.fail(id, message);
    return json(res, 502, { error: `vendor submit failed: ${message}` });
  }

  json(res, 202, { jobId: id, statusUrl: `${ctx.baseUrl}/generate/${id}` });
}

async function status(ctx: Context, id: string, res: ServerResponse): Promise<void> {
  const job = ctx.jobs.get(id);
  if (job === undefined) return json(res, 404, { error: "unknown job" });

  let current = job;
  try {
    current = await refresh(ctx, job);
  } catch (err) {
    // A vendor hiccup is not a job failure; the client polls again in a second.
    log(`  poll ${id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  json(res, 200, view(current));
}

async function collect(ctx: Context, id: string, res: ServerResponse): Promise<void> {
  const job = ctx.jobs.get(id);
  if (job === undefined) return json(res, 404, { error: "unknown job" });

  let current = job;
  if (current.blobPath === null) {
    try {
      current = await refresh(ctx, job);
    } catch (err) {
      log(`  collect ${id.slice(0, 8)} could not reach the vendor: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (current.blobPath === null) {
    return json(res, 409, { error: "result not ready", status: current.status, progress: current.progress });
  }

  const size = statSync(current.blobPath).size;
  res.writeHead(200, { "content-type": "video/mp4", "content-length": size });
  createReadStream(current.blobPath).pipe(res);
}

async function webhook(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Raw bytes, before any parsing: the signature covers exactly what arrived.
  const raw = await readBody(req, MAX_BODY_BYTES);
  const body = raw.toString("utf8");

  const verdict = verifyWebhook(
    body,
    { timestamp: header(req, "x-timestamp"), signature: header(req, "x-signature") },
    [webhookSecret, previousWebhookSecret],
  );
  if (!verdict.ok) {
    log(`  rejected webhook: ${verdict.reason}`);
    return json(res, 401, { error: "invalid signature", reason: verdict.reason });
  }

  let event: { request_id?: unknown; status?: unknown; payload?: { video?: { url?: unknown } } };
  try {
    event = JSON.parse(body) as typeof event;
  } catch {
    return json(res, 400, { error: "body must be JSON" });
  }
  if (typeof event.request_id !== "string") return json(res, 400, { error: "request_id is required" });

  const job = ctx.jobs.findByProviderRequest(event.request_id);
  if (job === undefined) {
    // Acknowledged on purpose: the vendor retries twice and gives up, and a
    // 404 here would only teach it that our endpoint is broken.
    log(`  webhook for unknown request ${event.request_id.slice(0, 8)} — acknowledged, ignored`);
    return json(res, 200, { ok: true, ignored: true });
  }

  const url = event.payload?.video?.url;
  if (event.status === "COMPLETED" && typeof url === "string" && job.blobPath === null) {
    try {
      // Fetch before answering: a 200 tells the vendor to stop retrying, and
      // the URL it sent us is the only place the bytes exist right now.
      await storeResult(ctx, job, url, verdict.secretIndex === 0 ? "webhook" : "webhook+rotation");
    } catch (err) {
      log(`  webhook download failed: ${err instanceof Error ? err.message : String(err)}`);
      return json(res, 502, { error: "could not store the result" });
    }
  }

  json(res, 200, { ok: true });
}

async function handle(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? "/", ctx.baseUrl);

  if (req.method === "POST" && pathname === "/generate") return generate(ctx, req, res);

  const jobRoute = /^\/generate\/([0-9a-zA-Z-]+)$/.exec(pathname);
  if (req.method === "GET" && jobRoute !== null) return status(ctx, jobRoute[1] ?? "", res);

  if (req.method === "POST" && pathname === "/webhooks/vendor") return webhook(ctx, req, res);

  const fileRoute = /^\/result\/([0-9a-zA-Z-]+)\.mp4$/.exec(pathname);
  if (req.method === "GET" && fileRoute !== null) return collect(ctx, fileRoute[1] ?? "", res);

  if (req.method === "GET" && pathname === "/healthz") return json(res, 200, { ok: true, db: ctx.jobs.path });

  json(res, 404, { error: `no route for ${req.method ?? "?"} ${pathname}` });
}

export interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

export function startServer(options: { port?: number; dbPath?: string } = {}): Promise<ServerHandle> {
  const port = options.port ?? appPort;
  const baseUrl = `http://127.0.0.1:${port}`;
  const jobs = new Jobs(options.dbPath ?? defaultDbPath);
  const resultsDir = join(dirname(jobs.path), "results");
  mkdirSync(resultsDir, { recursive: true });
  const ctx: Context = { jobs, baseUrl, resultsDir };

  const server = createServer((req, res) => {
    void handle(ctx, req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log(`  ! ${req.method ?? "?"} ${req.url ?? "?"}: ${message}`);
      if (res.headersSent) res.end();
      else json(res, 500, { error: message });
    });
  });

  let closed = false;
  const close = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) return resolve();
      closed = true;
      server.close((err) => {
        jobs.close();
        if (err) reject(err);
        else resolve();
      });
    });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ port, close }));
  });
}

// `node examples/before-after/before/server.ts` runs it on its own, which is
// also how the restart in `run.ts` gets a process with nothing in memory.
if (process.argv[1]?.endsWith("server.ts") === true) {
  const app = await startServer();
  process.stdout.write(`app on http://127.0.0.1:${String(app.port)} · db ${defaultDbPath}\n`);
}
