/**
 * Hosted mode: the same app context, running on an App Harness deployment.
 *
 * The local loop needs nothing but a directory. A deployment needs three facts —
 * where it is, which app, and a key — and the key is never written to disk: the
 * control plane reads it from `LEFTSPIN_APP_KEY` (or `--app-key`) at call time,
 * exactly like a provider key.
 *
 * `leftspin/hosted.json` therefore holds the address, not the credential:
 *
 *   { "api": "https://harness.example.com", "app": "0b5f…", "publishable_key": "pk_…" }
 *
 * The publishable key is safe in a file (it ships in the app binary); the secret
 * key is not, and never appears here.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { HarnessError } from "./errors.ts";
import { createRemoteHarness, type RemoteHarness } from "./remote/client.ts";

export interface HostedConfig {
  api: string;
  app: string;
  /** `pk_…` — needed to create a run as a user. Safe to store. */
  publishable_key?: string;
}

export const HOSTED_FILE = "hosted.json";

export function hostedPath(contextDir: string): string {
  return join(contextDir, HOSTED_FILE);
}

export async function readHostedConfig(contextDir: string): Promise<HostedConfig | null> {
  const path = hostedPath(contextDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<HostedConfig>;
    if (typeof parsed.api !== "string" || typeof parsed.app !== "string") return null;
    return {
      api: parsed.api.replace(/\/+$/, ""),
      app: parsed.app,
      ...(typeof parsed.publishable_key === "string" ? { publishable_key: parsed.publishable_key } : {}),
    };
  } catch {
    return null;
  }
}

export async function writeHostedConfig(contextDir: string, config: HostedConfig): Promise<string> {
  const path = hostedPath(contextDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** What a deployment says about itself, for `init` to prove the three facts at once. */
export interface HostedOverview {
  users?: number;
  runs?: number;
  spend_micros?: number;
  [key: string]: unknown;
}

function networkCode(err: unknown): string | undefined {
  const cause = (err as { cause?: { code?: string } }).cause;
  const code = cause?.code ?? (err as { code?: string }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Prove `api` + `app` + `appKey` before writing anything. A quickstart that fails
 * on the next command is worse than one that fails here, so every failure names
 * which of the three is wrong.
 */
export async function validateHosted(options: {
  api: string;
  app: string;
  appKey: string;
  fetchImpl?: typeof fetch;
}): Promise<HostedOverview> {
  const api = options.api.replace(/\/+$/, "");
  const url = `${api}/v1/admin/apps/${options.app}/overview`;
  const doFetch = options.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(url, {
      headers: { "x-secret-key": options.appKey },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const code = networkCode(err);
    throw new HarnessError(
      "config_invalid",
      `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`}. Is the App Harness running, and is the URL right?`,
      { api, code: code ?? null },
      { cause: err },
    );
  }

  // 403 is what this deployment answers for a key that does not match the app;
  // 401 is what a missing one gets. Both mean the same thing to a reader.
  if (res.status === 401 || res.status === 403) {
    throw new HarnessError(
      "config_invalid",
      `app_key_mismatch: ${api} rejected the app key for app ${options.app} (${String(res.status)}). Use the sk_ key printed when the app was created.`,
      { api, app: options.app, status: 401 },
    );
  }
  if (res.status === 404) {
    throw new HarnessError(
      "config_invalid",
      `app_not_found: app ${options.app} is not on ${api} (404). Check the id in ${"`leftspin apps list`"} on the operator's machine.`,
      { api, app: options.app, status: 404 },
    );
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new HarnessError(
      "config_invalid",
      `hosted_error: ${api} answered ${res.status} for app ${options.app}${body === "" ? "" : `: ${body}`}`,
      { api, app: options.app, status: res.status },
    );
  }
  return (await res.json()) as HostedOverview;
}

/** A remote harness for `run`/`eval`: a publishable key and a user id, nothing secret. */
export async function hostedHarness(
  config: HostedConfig,
  options: { publishableKey?: string; externalUserId: string; workflow?: string; fetchImpl?: typeof fetch },
): Promise<RemoteHarness> {
  const appKey = options.publishableKey ?? config.publishable_key;
  if (appKey === undefined || appKey === "") {
    throw new HarnessError(
      "config_invalid",
      "run needs a publishable key — pass --publishable-key pk_…, set LEFTSPIN_PUBLISHABLE_KEY, or re-run `leftspin init` with it. The secret key cannot create a run as a user.",
      { api: config.api, app: config.app },
    );
  }
  return createRemoteHarness({
    baseUrl: config.api,
    appKey,
    externalUserId: options.externalUserId,
    ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export interface TailEvent {
  seq: number;
  type: string;
  data: unknown;
  at?: string;
}

const TERMINAL = new Set(["completed", "failed", "canceled"]);

/**
 * `leftspin runs tail`: the control plane's paged event log, which is what the
 * workbench reads too. Polls until the run is terminal, so a 40-second job is
 * watchable without holding an SSE connection open in a terminal.
 */
export async function tailRun(options: {
  api: string;
  app: string;
  runId: string;
  appKey: string;
  fetchImpl?: typeof fetch;
  onEvent?: (event: TailEvent) => void;
  /** Injected for tests; 1 s is what a human reads comfortably. */
  intervalMs?: number;
  maxWaitMs?: number;
  now?: () => number;
}): Promise<{ status: string; events: number }> {
  const api = options.api.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const interval = options.intervalMs ?? 1_000;
  const deadline = now() + (options.maxWaitMs ?? 15 * 60_000);
  let after = 0;
  let status = "queued";
  let seen = 0;

  while (now() < deadline) {
    const url = `${api}/v1/admin/apps/${options.app}/runs/${options.runId}/events?after=${after}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { "x-secret-key": options.appKey },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      const code = networkCode(err);
      throw new HarnessError(
        "config_invalid",
        `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`} while tailing run ${options.runId}.`,
        { api, runId: options.runId, code: code ?? null },
        { cause: err },
      );
    }
    if (res.status === 401) {
      throw new HarnessError("config_invalid", `app_key_mismatch: ${api} rejected the app key (401).`, { api });
    }
    if (res.status === 404) {
      throw new HarnessError("config_invalid", `run_not_found: run ${options.runId} is not on app ${options.app} (404).`, {
        app: options.app,
        runId: options.runId,
      });
    }
    if (!res.ok) {
      throw new HarnessError("config_invalid", `hosted_error: ${api} answered ${res.status} while tailing ${options.runId}.`, {
        status: res.status,
      });
    }

    const body = (await res.json()) as { status?: string; events?: TailEvent[] };
    status = body.status ?? status;
    for (const event of body.events ?? []) {
      after = Math.max(after, event.seq);
      seen += 1;
      options.onEvent?.(event);
    }
    if (TERMINAL.has(status)) return { status, events: seen };
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  throw new HarnessError(
    "config_invalid",
    `tail_timeout: run ${options.runId} is still ${status} after ${Math.round((options.maxWaitMs ?? 15 * 60_000) / 1000)}s. It keeps running; tail it again or open the workbench.`,
    { runId: options.runId, status },
  );
}
