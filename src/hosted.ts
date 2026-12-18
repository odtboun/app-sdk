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

  // 403 can mean "key does not match" or "app disabled" — the engine puts the code in
  // the JSON body (`app_disabled`), so read it before blaming the key.
  if (res.status === 403) {
    let code: string | undefined;
    try {
      const body = (await res.clone().json()) as { error?: { code?: string } };
      code = body.error?.code;
    } catch {
      // non-JSON 403 falls back to key mismatch below
    }
    if (code === "app_disabled") {
      throw new HarnessError(
        "app_disabled",
        `app_disabled: app ${options.app} is disabled on ${api}. Ask the operator to re-enable it; keys and data are untouched.`,
        { api, app: options.app, status: 403 },
      );
    }
    throw new HarnessError(
      "config_invalid",
      `app_key_mismatch: ${api} rejected the app key for app ${options.app} (403). Use the sk_ key printed when the app was created.`,
      { api, app: options.app, status: 403 },
    );
  }
  // 401 is what a missing or wrong key gets.
  if (res.status === 401) {
    throw new HarnessError(
      "config_invalid",
      `app_key_mismatch: ${api} rejected the app key for app ${options.app} (401). Use the sk_ key printed when the app was created.`,
      { api, app: options.app, status: 401 },
    );
  }
  if (res.status === 404) {
    throw new HarnessError(
      "config_invalid",
      `app_not_found: app ${options.app} is not on ${api} (404). Check the app id with the operator.`,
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
    if (res.status === 401 || res.status === 403) {
      // Same distinction as validateHosted: 403 can mean a wrong key or a suspended app.
      let code: string | undefined;
      if (res.status === 403) {
        try {
          const body = (await res.clone().json()) as { error?: { code?: string } };
          code = body.error?.code;
        } catch {
          // non-JSON 403 is a key mismatch
        }
      }
      if (code === "app_disabled") {
        throw new HarnessError(
          "app_disabled",
          `app_disabled: app ${options.app} is disabled on ${api}. Ask the operator to re-enable it; keys and data are untouched.`,
          { api, app: options.app, status: 403, runId: options.runId },
        );
      }
      throw new HarnessError(
        "config_invalid",
        `app_key_mismatch: ${api} rejected the app key (${String(res.status)}) while tailing run ${options.runId}.`,
        { api, app: options.app, status: res.status, runId: options.runId },
      );
    }
    if (res.status === 404) {
      throw new HarnessError("config_invalid", `run_not_found: run ${options.runId} is not on app ${options.app} (404).`, {
        api,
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

export interface AppSecretMeta {
  name: string;
  key_version: number;
  updated_at: string;
  legacy?: boolean;
}

/** The error shape the engine uses: `{error: {code, message}}`. */
async function hostedError(
  what: string,
  api: string,
  res: Response,
  extra: Record<string, unknown> = {},
): Promise<HarnessError> {
  const text = await res.text().catch(() => "");
  let code: string | undefined;
  let message: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
    code = body.error?.code;
    message = body.error?.message;
  } catch {
    // non-JSON body: keep the status + snippet
  }
  if (res.status === 401) {
    return new HarnessError(
      "config_invalid",
      `app_key_mismatch: ${api} rejected the key (401). Use the sk_ key from the app's claim, not the publishable pk_ key.`,
      { api, status: 401, ...extra },
    );
  }
  if (res.status === 403 && code === "app_disabled") {
    return new HarnessError(
      "app_disabled",
      message ?? `app_disabled: the app is disabled on ${api}. Ask the operator to re-enable it.`,
      { api, status: 403, ...extra },
    );
  }
  if (res.status === 403) {
    return new HarnessError(
      "config_invalid",
      `app_key_mismatch: ${api} rejected the app key (403). Use the sk_ key from the app's claim.`,
      { api, status: 403, ...extra },
    );
  }
  if (res.status === 404) {
    return new HarnessError(
      "config_invalid",
      `${what}: ${api} answered 404. ${message ?? "Check the app id."}`,
      { api, status: 404, ...extra },
    );
  }
  if (res.status === 422) {
    return new HarnessError(
      "config_invalid",
      `${what}: ${message ?? `${api} rejected the value`} (422).`,
      { api, status: 422, ...extra },
    );
  }
  return new HarnessError(
    "provider_error",
    `${what}: ${api} answered ${String(res.status)}${message !== undefined ? `: ${message}` : text === "" ? "" : `: ${text.slice(0, 200)}`}`,
    { api, status: res.status, ...extra },
  );
}

/**
 * Store an app-level provider key (`llm_api_key`, `fal_api_key`, …). The value is sent
 * once over HTTPS and never returned by any endpoint; only the name and version come back.
 */
export async function putAppSecret(options: {
  api: string;
  app: string;
  appKey: string;
  name: string;
  value: string;
  fetchImpl?: typeof fetch;
}): Promise<{ name: string; key_version: number }> {
  const api = options.api.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${api}/v1/admin/apps/${options.app}/secrets/${encodeURIComponent(options.name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-secret-key": options.appKey },
      body: JSON.stringify({ value: options.value }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    const code = networkCode(err);
    throw new HarnessError(
      "config_invalid",
      `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`}.`,
      { api, code: code ?? null },
      { cause: err },
    );
  }
  if (!res.ok) throw await hostedError(`store ${options.name}`, api, res, { name: options.name });
  return (await res.json()) as { name: string; key_version: number };
}

/** Secret names + versions for an app; never values. */
export async function listAppSecrets(options: {
  api: string;
  app: string;
  appKey: string;
  fetchImpl?: typeof fetch;
}): Promise<AppSecretMeta[]> {
  const api = options.api.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${api}/v1/admin/apps/${options.app}/secrets`, {
      headers: { "x-secret-key": options.appKey },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    const code = networkCode(err);
    throw new HarnessError(
      "config_invalid",
      `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`}.`,
      { api, code: code ?? null },
      { cause: err },
    );
  }
  if (!res.ok) throw await hostedError("list provider keys", api, res);
  const body = (await res.json()) as { secrets?: AppSecretMeta[] };
  return body.secrets ?? [];
}

export interface UsageReport {
  window: string;
  user: {
    cost_micros: number;
    by_kind?: Array<{ kind: string; quantity: number; cost_micros: number; events: number }>;
    by_unit?: Array<{ kind: string; unit: string; quantity: number; cost_micros: number; events: number }>;
  };
  app: {
    spend_micros: number;
    protected_users: number;
    runs_this_month: number;
    storage_bytes: number;
    storage_limit_bytes: number;
    limits: Record<string, unknown>;
    plan: unknown;
  };
}

/**
 * `leftspin usage`: mint a session with the publishable key for one external user and
 * read `GET /v1/usage`. The app block is the whole app; the user block is that user.
 */
export async function hostedUsage(options: {
  api: string;
  publishableKey: string;
  externalUserId: string;
  window: string;
  fetchImpl?: typeof fetch;
}): Promise<UsageReport> {
  const api = options.api.replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  if (!["day", "week", "month"].includes(options.window)) {
    throw new HarnessError("config_invalid", `--window must be day, week or month (got '${options.window}').`);
  }
  let session: Response;
  try {
    session = await doFetch(`${api}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_key: options.publishableKey, external_user_id: options.externalUserId }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    const code = networkCode(err);
    throw new HarnessError(
      "config_invalid",
      `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`}.`,
      { api, code: code ?? null },
      { cause: err },
    );
  }
  if (!session.ok) throw await hostedError("create session", api, session);
  const body = (await session.json()) as { token?: string };
  if (typeof body.token !== "string") {
    throw new HarnessError("provider_error", "session: response had no token");
  }
  let res: Response;
  try {
    res = await doFetch(`${api}/v1/usage?window=${encodeURIComponent(options.window)}`, {
      headers: { authorization: `Bearer ${body.token}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    const code = networkCode(err);
    throw new HarnessError(
      "config_invalid",
      `api_unreachable: cannot reach ${api}${code === undefined ? "" : ` (${code})`}.`,
      { api, code: code ?? null },
      { cause: err },
    );
  }
  if (!res.ok) throw await hostedError("read usage", api, res);
  return (await res.json()) as UsageReport;
}
