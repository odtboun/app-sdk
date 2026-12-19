import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineAppContext, loadAppContext } from "../src/context/appcontext.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/wander/leftspin", import.meta.url));

async function withTempContext(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-ctx-"));
  try {
    await cp(FIXTURE, dir, { recursive: true });
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loads the prompt body without frontmatter, normalised", async () => {
  const ctx = await loadAppContext(FIXTURE);
  assert.match(ctx.systemPrompt, /^You are the travel assistant inside Waypoint/);
  assert.doesNotMatch(ctx.systemPrompt, /^---/);
  assert.doesNotMatch(ctx.systemPrompt, /name: Waypoint/);
  assert.equal(ctx.systemPrompt.endsWith("\n"), false);
});

test("reads policy, model and examples from frontmatter", async () => {
  const ctx = await loadAppContext(FIXTURE);
  assert.deepEqual(ctx.policy, {
    guardrails: ["Never invent prices or availability", "Never promise a refund"],
    output: { contract: "plain text, at most 3 sentences" },
  });
  assert.deepEqual(ctx.model, { default: "gpt-4o-mini", scout: "gpt-4o-mini" });
  assert.equal(ctx.examples, "");
});

test("declares tools sorted by name, with hot flags and modes", async () => {
  const ctx = await loadAppContext(FIXTURE);
  assert.deepEqual(
    ctx.toolDecls.map((t) => t.name),
    ["cancel_booking", "flight_detail", "search"],
  );
  const search = ctx.toolDecls.find((t) => t.name === "search");
  assert.equal(search?.hot, true);
  assert.equal(search?.schema["type"], "object");
  assert.deepEqual(ctx.toolModes, {
    search: "idempotent",
    flight_detail: "idempotent",
    cancel_booking: "reconcilable",
  });
});

test("loads playbooks and lists evals", async () => {
  const ctx = await loadAppContext(FIXTURE);
  assert.deepEqual([...ctx.playbooks.keys()], ["refund"]);
  assert.match(ctx.playbooks.get("refund") ?? "", /Refunds are processed by the airline/);
  assert.deepEqual(ctx.evals, ["smoke"]);
});

test("configHash is a function of file content, not of reading order", async () => {
  const a = await loadAppContext(FIXTURE);
  const b = await loadAppContext(FIXTURE);
  assert.equal(a.configHash, b.configHash);
  assert.match(a.configHash, /^[0-9a-f]{64}$/);
});

test("one byte in app.md changes the config hash", async () => {
  await withTempContext(async (dir) => {
    const before = (await loadAppContext(dir)).configHash;
    const path = join(dir, "app.md");
    await writeFile(path, `${await readFile(path, "utf8")} `);
    const after = (await loadAppContext(dir)).configHash;
    assert.notEqual(before, after);
  });
});

test("editing a tool declaration changes the config hash", async () => {
  await withTempContext(async (dir) => {
    const before = (await loadAppContext(dir)).configHash;
    const path = join(dir, "tools/search.yaml");
    await writeFile(path, (await readFile(path, "utf8")).replace("car rentals", "trains"));
    const after = (await loadAppContext(dir)).configHash;
    assert.notEqual(before, after);
  });
});

test("missing app.md explains how to fix it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-empty-"));
  try {
    await assert.rejects(loadAppContext(dir), /leftspin init/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("frontmatter alone is not a prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-frontmatter-"));
  try {
    await writeFile(join(dir, "app.md"), "---\nname: x\n---\n");
    await assert.rejects(loadAppContext(dir), /no prompt body/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("refuses a tool file whose declared name disagrees with its filename", async () => {
  await withTempContext(async (dir) => {
    await writeFile(join(dir, "tools/search.yaml"), "name: lookup\ndescription: x\nschema: {type: object}\n");
    await assert.rejects(loadAppContext(dir), /filename is the tool name/);
  });
});

test("refuses a tool without a description, because the model picks by description", async () => {
  await withTempContext(async (dir) => {
    await writeFile(join(dir, "tools/extra.yaml"), "schema: {type: object}\n");
    await assert.rejects(loadAppContext(dir), /missing 'description'/);
  });
});

test("refuses an unknown reconciliation mode rather than defaulting", async () => {
  await withTempContext(async (dir) => {
    await writeFile(
      join(dir, "tools/extra.yaml"),
      "description: x\nmode: retryable\nschema: {type: object}\n",
    );
    await assert.rejects(loadAppContext(dir), /must be one of idempotent, reconcilable, unreconcilable/);
  });
});

test("accepts a tool file that is itself a JSON Schema (json)", async () => {
  await withTempContext(async (dir) => {
    await writeFile(
      join(dir, "tools/weather.json"),
      JSON.stringify({ description: "Weather for a city", type: "object", properties: { city: { type: "string" } } }),
    );
    const ctx = await loadAppContext(dir);
    const weather = ctx.toolDecls.find((t) => t.name === "weather");
    assert.equal(weather?.schema["type"], "object");
    assert.equal(weather?.description, "Weather for a city");
  });
});

test("defineAppContext hashes content only, so equal inputs match", () => {
  const a = defineAppContext({ systemPrompt: "hello", tools: [] });
  const b = defineAppContext({ systemPrompt: "hello\n", tools: [] });
  assert.equal(a.configHash, b.configHash);
  const c = defineAppContext({ systemPrompt: "hello", policy: { p: 1 } });
  assert.notEqual(a.configHash, c.configHash);
});

test("defineAppContext refuses duplicate tools", () => {
  assert.throws(
    () =>
      defineAppContext({
        systemPrompt: "x",
        tools: [
          { name: "a", description: "d", schema: { type: "object" } },
          { name: "a", description: "d", schema: { type: "object" } },
        ],
      }),
    /duplicate tool 'a'/,
  );
});

test("preserves hosted execution fields from a tool declaration", async () => {
  await withTempContext(async (dir) => {
    await writeFile(
      join(dir, "tools/echo.yaml"),
      [
        "description: Echo the message through the app backend",
        "mode: reconcilable",
        "schema:",
        "  type: object",
        "  properties:",
        "    message: {type: string}",
        "  required: [message]",
        "  additionalProperties: false",
        "hot: true",
        "executor: http",
        "endpoint: https://api.example.com/tools/echo",
        "secret: tool_signing_key",
        "timeout_ms: 8000",
        "max_result_bytes: 4096",
        "approval: always",
        "cost_micros: 12",
      ].join("\n"),
    );
    const ctx = await loadAppContext(dir);
    const echo = ctx.toolDecls.find((t) => t.name === "echo");
    assert.deepEqual(echo, {
      name: "echo",
      description: "Echo the message through the app backend",
      schema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
        additionalProperties: false,
      },
      hot: true,
      executor: "http",
      endpoint: "https://api.example.com/tools/echo",
      secret: "tool_signing_key",
      timeout_ms: 8000,
      max_result_bytes: 4096,
      approval: "always",
      cost_micros: 12,
    });
    assert.equal(ctx.toolModes.echo, "reconcilable");
  });
});

test("a client tool needs no endpoint, and approval accepts a boolean", async () => {
  await withTempContext(async (dir) => {
    await writeFile(
      join(dir, "tools/contacts.yaml"),
      [
        "description: Read contacts from the device",
        "schema: {type: object, properties: {}}",
        "executor: client",
        "approval: false",
      ].join("\n"),
    );
    const ctx = await loadAppContext(dir);
    const contacts = ctx.toolDecls.find((t) => t.name === "contacts");
    assert.equal(contacts?.executor, "client");
    assert.equal(contacts?.endpoint, undefined);
    assert.equal(contacts?.approval, false);
  });
});

test("invalid hosted fields fail closed, naming the field", async () => {
  const cases: Array<[string, RegExp]> = [
    ["executor: lambda", /'executor' must be one of http, client/],
    ["endpoint: not a url", /'endpoint' is not a valid URL/],
    ["endpoint: ftp://example.com/tool", /'endpoint' must be http or https/],
    ["secret: ''", /'secret' must name an app secret/],
    ["timeout_ms: 0", /'timeout_ms' must be a positive integer/],
    ["timeout_ms: 1.5", /'timeout_ms' must be a positive integer/],
    ["max_result_bytes: -1", /'max_result_bytes' must be a positive integer/],
    ["approval: sometimes", /'approval' must be true, false or "always"/],
    ["cost_micros: -5", /'cost_micros' must be a non-negative integer/],
  ];
  for (const [line, pattern] of cases) {
    await withTempContext(async (dir) => {
      await writeFile(
        join(dir, "tools/bad.yaml"),
        `description: Bad tool\nschema: {type: object}\n${line}\n`,
      );
      await assert.rejects(loadAppContext(dir), pattern, line);
    });
  }
});

test("a root JSON-Schema tool file does not leak hosted metadata into its schema", async () => {
  await withTempContext(async (dir) => {
    await writeFile(
      join(dir, "tools/weather.json"),
      JSON.stringify({
        description: "Weather for a city",
        type: "object",
        properties: { city: { type: "string" } },
        executor: "http",
        endpoint: "https://api.example.com/weather",
        timeout_ms: 5000,
      }),
    );
    const ctx = await loadAppContext(dir);
    const weather = ctx.toolDecls.find((t) => t.name === "weather");
    assert.equal(weather?.executor, "http");
    assert.equal(weather?.timeout_ms, 5000);
    assert.equal(weather?.schema["executor"], undefined);
    assert.equal(weather?.schema["endpoint"], undefined);
    assert.equal(weather?.schema["timeout_ms"], undefined);
    assert.deepEqual(weather?.schema["properties"], { city: { type: "string" } });
  });
});
