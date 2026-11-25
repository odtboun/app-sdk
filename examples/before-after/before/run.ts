/**
 * The demo: submit one job, watch it, then collect it from a process that did
 * not submit it.
 *
 *   node examples/before-after/before/run.ts
 *   BEFORE_AFTER_DELAY_MS=2000 node examples/before-after/before/run.ts
 *
 * The second half is the interesting one: the server is closed and a fresh
 * `server.ts` process is started against the same SQLite file. That is the
 * app-closed-for-ten-minutes case, and it is the case a request/response
 * backend gets wrong.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";

import { appUrl, delayMs, previousWebhookSecret, prompt, webhookSecret } from "../config.ts";
import { startProvider } from "../provider.ts";
import { defaultDbPath } from "./jobs.ts";
import { startServer } from "./server.ts";

interface StatusView {
  status: string;
  progress: number;
  resultUrl: string | null;
  attempts: number;
  vendorRequestId: string | null;
  finishedVia: string | null;
  error: string | null;
}

const serverEntry = fileURLToPath(new URL("./server.ts", import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function signature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

async function deliverWebhook(timestamp: string, signatureHeader: string, body: string): Promise<number> {
  const res = await fetch(`${appUrl}/webhooks/vendor`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-timestamp": timestamp, "x-signature": signatureHeader },
    body,
  });
  return res.status;
}

async function waitForHealth(child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server process exited with ${String(child.exitCode)}`);
    try {
      const res = await fetch(`${appUrl}/healthz`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  throw new Error(`server did not answer /healthz within ${String(timeoutMs)} ms`);
}

// The vendor signs with its own secret; point it at the one this app verifies.
process.env.BEFORE_AFTER_VENDOR_WEBHOOK_SECRET ??= webhookSecret;

const provider = await startProvider();
const server = await startServer();
let child: ChildProcess | null = null;
let code = 0;

try {
  const started = Date.now();
  const submit = await fetch(`${appUrl}/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  const submitted = await readJson<{ jobId: string; statusUrl: string }>(submit);
  if (submit.status !== 202 || typeof submitted.jobId !== "string") {
    throw new Error(`POST /generate answered ${String(submit.status)}`);
  }
  const jobId = submitted.jobId;
  console.log(`submit    ${jobId.slice(0, 8)} · "${prompt.slice(0, 44)}…" · vendor takes ${String(delayMs)} ms`);

  let clientPolls = 0;
  let view: StatusView | null = null;
  let lastLine = "";
  const deadline = Date.now() + delayMs + 60_000;

  while (Date.now() < deadline) {
    await sleep(1_000);
    clientPolls += 1;
    const res = await fetch(`${appUrl}/generate/${jobId}`);
    view = await readJson<StatusView>(res);
    const line = `${view.status.padEnd(9)} ${String(Math.round(view.progress * 100)).padStart(3)}%`;
    if (line !== lastLine) {
      console.log(`poll ${String(clientPolls).padStart(2)}    ${line}`);
      lastLine = line;
    }
    if (view.status === "completed" || view.status === "failed") break;
  }

  const readySeconds = (Date.now() - started) / 1000;
  if (view === null || view.status !== "completed") {
    throw new Error(`job ended as ${view?.status ?? "unknown"}${view?.error ? `: ${view.error}` : ""}`);
  }
  console.log(
    `done      ready in ${readySeconds.toFixed(1)}s · ${String(clientPolls)} client polls · ${String(view.attempts)} vendor polls · closed by ${view.finishedVia ?? "?"}`,
  );

  const resultUrl = view.resultUrl;
  const vendorRequestId = view.vendorRequestId;
  if (resultUrl === null || vendorRequestId === null) throw new Error("completed job without a result URL");

  // --- restart: close this process's server, serve the same job from a new one
  await server.close();
  console.log("restart   server closed · starting a fresh process against the same SQLite file");
  child = spawn(process.execPath, [serverEntry], { stdio: ["ignore", "inherit", "inherit"] });
  await waitForHealth(child, 10_000);

  const collected = await fetch(`${appUrl}/result/${jobId}.mp4`);
  const bytes = Buffer.from(await collected.arrayBuffer());
  const magic = bytes.subarray(4, 12).toString("ascii");
  console.log(
    `collect   GET /result/${jobId.slice(0, 8)}….mp4 → ${String(collected.status)} ${collected.headers.get("content-type") ?? "?"} · ${String(bytes.length)} bytes · "${magic}"`,
  );
  if (collected.status !== 200 || bytes.length === 0) throw new Error("the second process could not serve the result");

  // --- webhook verification, against the running process
  const timestamp = String(Date.now());
  const body = JSON.stringify({
    request_id: vendorRequestId,
    status: "COMPLETED",
    payload: { video: { url: "http://127.0.0.1:0/never-fetched.mp4" } },
  });
  const forged = await deliverWebhook(timestamp, signature("whsec_not_ours", timestamp, body), body);
  const rotated = await deliverWebhook(timestamp, signature(previousWebhookSecret, timestamp, body), body);
  console.log(`webhook   forged signature → ${String(forged)} · previous secret (rotation) → ${String(rotated)}`);
  if (forged !== 401 || rotated !== 200) throw new Error("webhook verification did not behave");

  console.log(`summary   ${readySeconds.toFixed(1)}s to a playable result · ${String(bytes.length)} bytes · db ${defaultDbPath}`);
} catch (err) {
  console.error(`failed    ${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  if (child !== null) {
    const running = child;
    if (running.exitCode === null) {
      await new Promise<void>((resolve) => {
        running.once("exit", () => resolve());
        running.kill("SIGTERM");
      });
    }
  }
  await server.close();
  await provider.close();
}

process.exit(code);
