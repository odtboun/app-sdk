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
    await assert.rejects(loadAppContext(dir), /app-harness init/);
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
