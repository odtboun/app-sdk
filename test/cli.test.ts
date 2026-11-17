import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The CLI is the first thirty seconds of this package, so it is tested as a
 * program: spawned, from a temporary directory, with the exit code asserted.
 */

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function run(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", LEFTSPIN_PROVIDER: "" },
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "leftspin-cli-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("--help lists the commands and exits zero", async () => {
  await withDir(async (dir) => {
    const { code, stdout } = run(["--help"], dir);
    assert.equal(code, 0);
    for (const command of ["init", "run", "dev", "eval", "bench", "describe", "pending", "call"]) {
      assert.match(stdout, new RegExp(`\\b${command}\\b`));
    }
  });
});

test("init scaffolds a context, and running it again never overwrites a prompt", async () => {
  await withDir(async (dir) => {
    const first = run(["init"], dir);
    assert.equal(first.code, 0, first.stderr);

    const appMd = join(dir, "leftspin", "app.md");
    const original = await readFile(appMd, "utf8");
    assert.match(original, /^---\nname: MyApp/);

    await writeFile(appMd, `${original}\nEdited by a human.\n`);
    const second = run(["init"], dir);
    assert.equal(second.code, 0);
    assert.match(second.stdout, /already exists/);
    assert.match(await readFile(appMd, "utf8"), /Edited by a human/);
  });
});

test("run works with no configuration at all, and prints a metrics line", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const { code, stdout, stderr } = run(["run", "find", "me", "a", "flight", "to", "Lisbon"], dir);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /\[tool\] search/);
    assert.match(stdout, /\[result\] ok/);
    assert.match(stdout, /→ ok/);
    assert.match(stdout, /cost \$/);
    assert.match(stderr, /no API key found/);

    // The journal is real: a second command can read the run back.
    const described = run(["describe"], dir);
    assert.match(described.stdout, /prefix\s+[0-9a-f]{16}/);
  });
});

test("eval passes on a fresh scaffold", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const { code, stdout } = run(["eval"], dir);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /1\/1 passed/);
    assert.match(stdout, /search\s+1\/1/);
  });
});

test("bench prints two layouts and a signed delta", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const { code, stdout } = run(["bench", "--iterations", "5"], dir);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /harness/);
    assert.match(stdout, /naive/);
    assert.match(stdout, /harness vs naive: -\d/);
    assert.match(stdout, /simulated usage/);
  });
});

test("describe names every tool and its reconciliation mode", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const { stdout } = run(["describe"], dir);
    assert.match(stdout, /search\s+idempotent\s+inline/);
    assert.match(stdout, /playbooks:\s*\n\s+refund/);
  });
});

test("a run with no input and an unknown command both fail loudly", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const noInput = run(["run"], dir);
    assert.equal(noInput.code, 1);
    assert.match(noInput.stderr, /needs input/);

    const unknown = run(["frobnicate"], dir);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown command/);
  });
});

test("a missing context explains how to create one", async () => {
  await withDir(async (dir) => {
    const { code, stderr } = run(["run", "hello"], dir);
    assert.equal(code, 1);
    assert.match(stderr, /app-harness init/);
  });
});

test("config reports the provider it would use, without secrets", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const { stdout } = run(["config"], dir);
    assert.match(stdout, /provider\s+mock/);
    assert.match(stdout, /model\s+gpt-4o-mini/);
    assert.doesNotMatch(stdout, /sk-/);
  });
});

test("dev reads turns from stdin and reports each one", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    const result = spawnSync(process.execPath, [CLI, "dev"], {
      cwd: dir,
      encoding: "utf8",
      input: "hello there\n/quit\n",
      env: { ...process.env, NODE_NO_WARNINGS: "1", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", LEFTSPIN_PROVIDER: "" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /app-harness dev/);
    assert.match(result.stdout, /cost \$/);
  });
});

test("a declared tool with no handler points at leftspin.config.ts", async () => {
  await withDir(async (dir) => {
    run(["init"], dir);
    await writeFile(
      join(dir, "leftspin", "tools", "charge.yaml"),
      "description: Charge the card on file\nmode: unreconcilable\ntype: object\nproperties:\n  amount: {type: integer}\n",
    );
    const { code, stderr } = run(["run", "hello"], dir);
    assert.equal(code, 1);
    assert.match(stderr, /no handler for charge/);
    assert.match(stderr, /leftspin\.config\.ts/);
  });
});

test("call runs one binding: an artifact id and the cost the row charged", async () => {
  await withDir(async (dir) => {
    assert.equal(run(["init"], dir).code, 0);

    // No model in the loop and no key: one binding, one artifact, one price.
    const image = run(["call", "image", "a", "watercolour", "cat", "--json"], dir);
    assert.equal(image.code, 0, image.stderr);
    const out = JSON.parse(image.stdout) as {
      artifact_id: string;
      modality: string;
      provider: string;
      unit: string;
      quantity: number;
      cost_micros: number;
    };
    assert.match(out.artifact_id, /^att_[0-9a-f]{12}$/);
    assert.equal(out.modality, "image");
    assert.equal(out.provider, "mock");
    assert.equal(out.unit, "image");
    assert.equal(out.quantity, 1);
    assert.equal(out.cost_micros, 3_000);

    // A binding the library has never seen, on the command line, changes the price.
    const custom = run(
      [
        "call",
        "image",
        "a cat",
        "--binding",
        JSON.stringify({
          capability: "image",
          provider: "acme",
          model: "acme/paint-1",
          endpoint: "mock://local/image",
          transport: "sync",
          auth: { header: "", scheme: "", env: "" },
          fields: { prompt: "prompt" },
          result_paths: ["images.0.url"],
          unit: "image",
          price_micros_per_unit: 7_000,
        }),
      ],
      dir,
    );
    assert.equal(custom.code, 0, custom.stderr);
    assert.match(custom.stdout, /acme\/acme\/paint-1 · image · 1 image · \$0\.007000/);

    const unknown = run(["call", "telepathy", "hi"], dir);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown capability/);

    // A clip is a file, but a binding takes a URL: without one, it refuses before
    // the first fetch instead of sending bytes nobody can read.
    const noUrl = run(["call", "video_understanding", "what happens?"], dir);
    assert.equal(noUrl.code, 1);
    assert.match(noUrl.stderr, /media_invalid/);
    assert.match(noUrl.stderr, /needs a video attachment|reachable URL/);
  });
});

test("push --dry-run prints the exact spec a runtime would receive, and sends nothing", async () => {
  await withDir(async (dir) => {
    assert.equal(run(["init"], dir).code, 0);
    // No --app / --secret-key and no server: a dry run must still work offline and
    // must not even try a socket. The runtime takes normalised JSON, so the spec is
    // the contract — print it, assert its shape.
    const { code, stdout, stderr } = run(["push", "--dry-run"], dir);
    assert.equal(code, 0, stderr);

    const spec = JSON.parse(stdout.slice(0, stdout.lastIndexOf("}") + 1));
    assert.equal(typeof spec.system, "string");
    assert.ok(spec.system.length > 0);
    assert.equal(typeof spec.policy, "object");
    assert.ok(Array.isArray(spec.tools));
    for (const tool of spec.tools) {
      assert.equal(typeof tool.name, "string");
      assert.equal(typeof tool.schema, "object");
      assert.ok(["idempotent", "reconcilable", "unreconcilable"].includes(tool.mode));
    }
    assert.match(stdout, /prefix\s+[0-9a-f]{16}/);
  });
});

test("push without an app id is a usage error, not a crash", async () => {
  await withDir(async (dir) => {
    assert.equal(run(["init"], dir).code, 0);
    const { code, stderr } = run(["push"], dir);
    assert.equal(code, 1);
    assert.match(stderr, /config_invalid/);
    assert.match(stderr, /--app/);
  });
});

test("push parses --api/--app/--secret-key as values, not as booleans", async () => {
  await withDir(async (dir) => {
    assert.equal(run(["init"], dir).code, 0);
    // Unreachable port: the point is that the URL reached the client intact. A flag
    // missing from FLAGS_WITH_VALUES becomes the literal "true" and fails here.
    const { code, stderr } = run(
      ["push", "--api", "http://127.0.0.1:9", "--app", "app_test", "--secret-key", "sk_test_x"],
      dir,
    );
    assert.equal(code, 1);
    assert.doesNotMatch(stderr, /Failed to parse URL/);
    assert.match(stderr, /push_failed|fetch failed/i);
  });
});

test("--version prints the manifest version, not the help text", async () => {
  // `--version` leaves the command at its default, which is "help"; that ordering bug
  // made the flag print the banner for as long as the flag existed.
  const dir = await mkdtemp(join(tmpdir(), "leftspin-ver-"));
  const pkg = JSON.parse(await readFile(join(fileURLToPath(new URL("..", import.meta.url)), "package.json"), "utf8")) as { version: string };
  const long = spawnSync(process.execPath, [CLI, "--version"], { cwd: dir, encoding: "utf8" });
  assert.equal(long.stdout.trim(), pkg.version);
  const short = spawnSync(process.execPath, [CLI, "version"], { cwd: dir, encoding: "utf8" });
  assert.equal(short.stdout.trim(), pkg.version);
  await rm(dir, { recursive: true, force: true });
});

test("call --detach submits, pending lists it, and --run finishes the same run", async () => {
  // The whole submit-and-return loop, offline, through the mock's queue binding: the
  // path a serverless deployment walks instead of holding a socket for five minutes.
  await withDir(async (dir) => {
    assert.equal(run(["init", "."], dir).code, 0);

    const detached = run(["--dir", ".", "call", "video", "a cat surfing", "--media", "mock", "--detach"], dir);
    assert.equal(detached.code, 0, detached.stderr);
    const match = /^pending\s+([0-9a-f-]{36})/m.exec(detached.stdout);
    assert.ok(match !== null, `expected a pending line, got: ${detached.stdout}`);
    const runId = match[1] as string;
    assert.match(detached.stdout, /app-harness pending/);

    const listed = run(["--dir", ".", "pending"], dir);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, new RegExp(runId.slice(0, 8)));

    const resumed = run(["--dir", ".", "call", "video", "a cat surfing", "--media", "mock", "--run", runId], dir);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /mock\/mock-gif-v1 · video/);

    const after = run(["--dir", ".", "pending"], dir);
    assert.equal(after.stdout.trim(), "nothing pending", "the run finished, and the journal says so");
  });
});
