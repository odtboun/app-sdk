import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hostedUsage, listAppSecrets, putAppSecret, validateHosted } from "../src/hosted.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A tiny stand-in for the deployment's admin + session + usage surface. */
async function withServer(
  handler: (req: Recorded, res: http.ServerResponse) => void,
  fn: (base: string, requests: Recorded[]) => Promise<void>,
): Promise<void> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const rec: Recorded = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`;
  try {
    await fn(base, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const USAGE = {
  window: "month",
  user: {
    cost_micros: 1250,
    by_kind: [{ kind: "llm", quantity: 10, cost_micros: 1250, events: 1 }],
    by_unit: [{ kind: "llm", unit: "token", quantity: 10, cost_micros: 1250, events: 1 }],
  },
  app: {
    spend_micros: 2500,
    protected_users: 2,
    runs_this_month: 3,
    storage_bytes: 2048,
    storage_limit_bytes: 524_288_000,
    limits: { runs_per_month: 3000, max_concurrent_runs: 1, runs_per_day_per_user: 20 },
    plan: "hobby",
  },
};

/** Run the CLI asynchronously so the in-process fake server can answer. */
function runCli(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        LEFTSPIN_PROVIDER: "",
        OPENROUTER_API_KEY: "",
        FAL_KEY: "",
        LEFTSPIN_PROVIDER_KEY: "",
        LEFTSPIN_API_KEY: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test("validateHosted surfaces app_disabled instead of blaming the key", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/v1/admin/apps/app_1/overview" && req.headers["x-secret-key"] === "sk_disabled") {
        json(res, 403, {
          error: { code: "app_disabled", message: "app_disabled: this app is disabled; contact the operator" },
        });
        return;
      }
      if (req.url === "/v1/admin/apps/app_1/overview") {
        json(res, 200, { runs: 3, users: 1, spend_micros: 2500 });
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "nope" } });
    },
    async (base) => {
      await assert.rejects(
        () => validateHosted({ api: base, app: "app_1", appKey: "sk_disabled" }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          assert.equal(e.code, "app_disabled");
          assert.match(String(e.message), /disabled/);
          return true;
        },
      );
      const ok = await validateHosted({ api: base, app: "app_1", appKey: "sk_good" });
      assert.equal(ok.runs, 3);
    },
  );
});

test("putAppSecret sends the key once and never returns or echoes it", async () => {
  let seen: Recorded | undefined;
  await withServer(
    (req, res) => {
      if (req.method === "PUT" && req.url === "/v1/admin/apps/app_1/secrets/fal_api_key") {
        seen = req;
        if (req.headers["x-secret-key"] !== "sk_test") {
          json(res, 403, { error: { code: "forbidden", message: "secret key does not match app" } });
          return;
        }
        json(res, 200, { name: "fal_api_key", key_version: 1 });
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "no" } });
    },
    async (base) => {
      const result = await putAppSecret({
        api: base,
        app: "app_1",
        appKey: "sk_test",
        name: "fal_api_key",
        value: "fal-key-value",
      });
      assert.deepEqual(result, { name: "fal_api_key", key_version: 1 });
      assert.equal(seen?.headers["x-secret-key"], "sk_test");
      assert.deepEqual(JSON.parse(seen?.body ?? "{}"), { value: "fal-key-value" });
      assert.ok(!JSON.stringify(result).includes("fal-key-value"));

      await assert.rejects(
        () =>
          putAppSecret({ api: base, app: "app_1", appKey: "sk_wrong", name: "fal_api_key", value: "v" }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          assert.equal(e.code, "config_invalid");
          assert.match(String(e.message), /app_key_mismatch/);
          return true;
        },
      );
    },
  );
});

test("listAppSecrets returns names and versions only", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/v1/admin/apps/app_1/secrets") {
        json(res, 200, {
          secrets: [{ name: "fal_api_key", key_version: 2, updated_at: "2026-12-18T00:00:00Z" }],
        });
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "no" } });
    },
    async (base) => {
      const secrets = await listAppSecrets({ api: base, app: "app_1", appKey: "sk_test" });
      assert.deepEqual(secrets, [
        { name: "fal_api_key", key_version: 2, updated_at: "2026-12-18T00:00:00Z" },
      ]);
      assert.ok(!JSON.stringify(secrets).includes("value"));
    },
  );
});

test("hostedUsage mints a session with the publishable key and reads the window", async () => {
  const paths: string[] = [];
  await withServer(
    (req, res) => {
      paths.push(`${req.method} ${req.url}`);
      if (req.method === "POST" && req.url === "/v1/session") {
        const body = JSON.parse(req.body) as { app_key?: string; external_user_id?: string };
        if (body.app_key !== "pk_test") {
          json(res, 401, { error: { code: "unauthorized", message: "unknown app key" } });
          return;
        }
        json(res, 200, { token: "jwt_test", expires_at: 9_999_999_999 });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/usage?window=week" && req.headers.authorization === "Bearer jwt_test") {
        json(res, 200, { ...USAGE, window: "week" });
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "no" } });
    },
    async (base) => {
      const report = await hostedUsage({
        api: base,
        publishableKey: "pk_test",
        externalUserId: "u_1",
        window: "week",
      });
      assert.equal(report.window, "week");
      assert.equal(report.app.runs_this_month, 3);
      assert.deepEqual(paths, ["POST /v1/session", "GET /v1/usage?window=week"]);
    },
  );
});

test("CLI: provider set fal reads FAL_KEY, stores it, and never prints the value", async () => {
  await withServer(
    (req, res) => {
      if (req.method === "PUT" && req.url === "/v1/admin/apps/app_1/secrets/fal_api_key") {
        json(res, 200, { name: "fal_api_key", key_version: 1 });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/admin/apps/app_1/secrets") {
        json(res, 200, {
          secrets: [{ name: "fal_api_key", key_version: 1, updated_at: "2026-12-18T00:00:00Z" }],
        });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        json(res, 200, { token: "jwt_cli", expires_at: 9_999_999_999 });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/usage?window=month" && req.headers.authorization === "Bearer jwt_cli") {
        json(res, 200, USAGE);
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "no" } });
    },
    async (base, requests) => {
      const dir = await mkdtemp(join(tmpdir(), "leftspin-hosted-cli-"));
      try {
        await mkdir(join(dir, "leftspin"), { recursive: true });
        await writeFile(
          join(dir, "leftspin", "hosted.json"),
          JSON.stringify({ api: base, app: "app_1", publishable_key: "pk_test" }),
        );
        const env = {
          FAL_KEY: "fal-secret-value",
          LEFTSPIN_APP_KEY: "sk_test",
        };
        const set = await runCli(["provider", "set", "fal"], dir, env);
        assert.equal(set.code, 0, set.stderr);
        assert.match(set.stdout, /stored\s+fal_api_key/);
        assert.match(set.stdout, /key version 1/);
        assert.ok(!set.stdout.includes("fal-secret-value"));
        assert.ok(!set.stderr.includes("fal-secret-value"));
        const put = requests.find((r) => r.method === "PUT");
        assert.equal(put?.headers["x-secret-key"], "sk_test");
        assert.deepEqual(JSON.parse(put?.body ?? "{}"), { value: "fal-secret-value" });

        const list = await runCli(["provider", "list"], dir, env);
        assert.equal(list.code, 0, list.stderr);
        assert.match(list.stdout, /fal_api_key\s+v1/);

        const usage = await runCli(["usage", "--window", "month", "--json"], dir, env);
        assert.equal(usage.code, 0, usage.stderr);
        const parsed = JSON.parse(usage.stdout) as typeof USAGE;
        assert.equal(parsed.app.plan, "hobby");
        assert.equal(parsed.user.cost_micros, 1250);

        const human = await runCli(["usage", "--user", "u_cli"], dir, env);
        assert.equal(human.code, 0, human.stderr);
        assert.match(human.stdout, /plan hobby/);
        assert.match(human.stdout, /spend\s+\$0\.002500/);
        assert.match(human.stdout, /user\s+u_cli/);
        assert.match(human.stdout, /runs_per_month=3000/);
        const session = requests.filter((r) => r.url === "/v1/session").at(-1);
        assert.equal(JSON.parse(session?.body ?? "{}").external_user_id, "u_cli");

        const missing = await runCli(["provider", "set", "openrouter"], dir, {
          LEFTSPIN_APP_KEY: "sk_test",
        });
        assert.notEqual(missing.code, 0);
        assert.match(missing.stderr, /provider set needs the key/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

test("CLI: provider set fails clearly without an app key or hosted context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-hosted-cli-"));
  try {
    await mkdir(join(dir, "leftspin"), { recursive: true });
    await writeFile(
      join(dir, "leftspin", "hosted.json"),
      JSON.stringify({ api: "http://127.0.0.1:9", app: "app_1", publishable_key: "pk_test" }),
    );
    const res = await runCli(["provider", "set", "fal"], dir, { FAL_KEY: "x" });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /app-key sk_/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
