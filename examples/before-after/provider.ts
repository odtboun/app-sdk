/**
 * A fake generation vendor, and the only thing both implementations talk to.
 *
 * It speaks the same queue protocol as a real one — submit, poll, fetch, and a
 * signed webhook when the job finishes — so the "before" code has to do the real
 * work (polling, retry, webhook verification, secret rotation) and the "after"
 * code can describe the same vendor as one binding row.
 *
 *   node examples/before-after/provider.ts      # run it on its own
 *
 * Nothing here is a strawman: this is what a vendor's API looks like.
 */
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { delayMs, model, providerKey, providerPort } from "./config.ts";

interface Job {
  id: string;
  prompt: string;
  startedAt: number;
  finishedAt: number | null;
  webhookUrl: string | null;
}

const jobs = new Map<string, Job>();
let requests = 0;

/** Opt-in flake, so the retry paths are exercised against something real. */
const flakeEvery = Number(process.env.BEFORE_AFTER_PROVIDER_FLAKE ?? 0);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.length > 1_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function progressOf(job: Job): number {
  if (job.finishedAt !== null) return 1;
  return Math.min(0.99, (Date.now() - job.startedAt) / delayMs);
}

function stateOf(job: Job): "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" {
  if (job.finishedAt !== null) return "COMPLETED";
  return Date.now() - job.startedAt < 2_000 ? "IN_QUEUE" : "IN_PROGRESS";
}

/** The vendor's webhook: signed body, timestamp header, at-least-once delivery. */
async function deliverWebhook(job: Job): Promise<void> {
  if (job.webhookUrl === null) return;
  const secret = process.env.BEFORE_AFTER_VENDOR_WEBHOOK_SECRET ?? "whsec_vendor_demo";
  const payload = JSON.stringify({
    request_id: job.id,
    status: "COMPLETED",
    payload: { video: { url: `http://127.0.0.1:${providerPort}/files/${job.id}.mp4` } },
  });
  const timestamp = String(Date.now());
  const signature = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex")}`;

  // Two attempts, then give up: the vendor is not responsible for your endpoint.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(job.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-timestamp": timestamp,
          "x-signature": signature,
        },
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) return;
    } catch {
      // fall through to the retry
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${providerPort}`);
  requests += 1;
  if (flakeEvery > 0 && requests % flakeEvery === 0) {
    json(res, 503, { detail: "temporarily unavailable" });
    return;
  }
  // Bytes come from a CDN in the real world: public, unauthenticated, cacheable.
  const file = url.pathname.match(/^\/files\/([0-9a-f-]+)\.mp4$/);
  if (req.method === "GET" && file !== null) {
    const bytes = Buffer.alloc(64 * 1024, 0x20);
    bytes.write("ftypisom", 4, "ascii");
    res.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.length });
    res.end(bytes);
    return;
  }

  if ((req.headers.authorization ?? "") !== `Key ${providerKey}`) {
    json(res, 401, { detail: "bad or missing key" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/queue") {
    const parsed = JSON.parse(await readBody(req)) as { prompt?: string; webhook_url?: string };
    const job: Job = {
      id: randomUUID(),
      prompt: parsed.prompt ?? "",
      startedAt: Date.now(),
      finishedAt: null,
      webhookUrl: parsed.webhook_url ?? null,
    };
    jobs.set(job.id, job);
    setTimeout(() => {
      job.finishedAt = Date.now();
      void deliverWebhook(job);
    }, delayMs).unref();
    json(res, 200, {
      request_id: job.id,
      status_url: `http://127.0.0.1:${providerPort}/status/${job.id}`,
      response_url: `http://127.0.0.1:${providerPort}/result/${job.id}`,
    });
    return;
  }

  const status = url.pathname.match(/^\/status\/([0-9a-f-]+)$/);
  if (req.method === "GET" && status !== null) {
    const job = jobs.get(status[1] ?? "");
    if (job === undefined) return json(res, 404, { detail: "unknown request" });
    return json(res, 200, {
      status: stateOf(job),
      progress: progressOf(job),
      model,
      queue_position: stateOf(job) === "IN_QUEUE" ? 1 : 0,
    });
  }

  const result = url.pathname.match(/^\/result\/([0-9a-f-]+)$/);
  if (req.method === "GET" && result !== null) {
    const job = jobs.get(result[1] ?? "");
    if (job === undefined) return json(res, 404, { detail: "unknown request" });
    if (job.finishedAt === null) return json(res, 202, { detail: "still running" });
    return json(res, 200, {
      video: { url: `http://127.0.0.1:${providerPort}/files/${job.id}.mp4` },
      seed: 42,
      timings: { inference: (job.finishedAt - job.startedAt) / 1000 },
    });
  }

  json(res, 404, { detail: "not found" });
}

/** Start the vendor in-process. Both examples call this, so one command is enough. */
export function startProvider(): Promise<{ close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      json(res, 500, { detail: err instanceof Error ? err.message : String(err) });
    });
  });
  return new Promise((resolve) => {
    server.listen(providerPort, "127.0.0.1", () => {
      resolve({
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

// `node examples/before-after/provider.ts` starts it and keeps it up.
if (process.argv[1]?.endsWith("provider.ts") === true) {
  await startProvider();
  process.stdout.write(`vendor on http://127.0.0.1:${providerPort} · ${delayMs} ms per job\n`);
}
