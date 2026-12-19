#!/usr/bin/env node
/**
 * `leftspin` — the CLI.
 *
 * It exists so the first 30 seconds need no configuration: `init`, then `run`,
 * and you get a real run through the real loop with the mock provider, a
 * metrics line, and a journal on disk. No account, no key, no network.
 *
 * Hand-written arg parsing on purpose: a dependency-free package does not get to
 * take a dependency for twenty flags.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";

import { CONTEXT_DIR, loadAppContext } from "./context/appcontext.ts";
import { buildCachePlan } from "./context/packager.ts";
import { HarnessError, isHarnessError } from "./errors.ts";
import { bench, formatBenchReport } from "./eval/bench.ts";
import { formatEvalReport, loadEvalCases, runEvals } from "./eval/runner.ts";
import {
  hostedHarness,
  hostedUsage,
  listAppSecrets,
  putAppSecret,
  readHostedConfig,
  tailRun,
  validateHosted,
  writeHostedConfig,
} from "./hosted.ts";
import { createHarness, type AppHarness } from "./loop/harness.ts";
import type { Harness } from "./types.ts";
import { MIME_ALLOWLIST, imageSize, mimeFromExtension, mimeFromMagic, mp4DurationMs } from "./media/attachments.ts";
import { directoryBlobStore, memoryBlobStore } from "./media/blobs.ts";
import {
  MODEL_CAPABILITIES,
  assertBinding,
  capabilityModality,
  summarizeBindings,
  type BillingUnit,
  type BindingParams,
  type ModelBinding,
  type ModelCapability,
} from "./media/bindings.ts";
import { falMediaProvider, falModelBindings } from "./media/fal.ts";
import { mockBindingFetch, mockBindings, mockMediaProvider, type MockMediaProvider } from "./media/mock.ts";
import { VIDEO_DESCRIBE } from "./media/tools.ts";
import { MOCK_MEDIA, mockProvider } from "./providers/mock.ts";
import { ANTHROPIC_MEDIA, anthropicProvider } from "./providers/anthropic.ts";
import { OPENAI_MEDIA, openAICompatibleProvider } from "./providers/openai.ts";
import { memoryStore } from "./store/memory.ts";
import { sqliteStore } from "./store/sqlite.ts";
import type {
  Attachment,
  Event,
  MediaCapabilities,
  MediaProvider,
  Modality,
  Provider,
  RunInput,
  Shape,
  Tool,
} from "./types.ts";
import { sha256Hex } from "./util/canonical.ts";
import { VERSION } from "./version.ts";


const HELP = `App SDK (leftspin) — a byte-stable-prefix tool loop for mobile AI features

Usage
  leftspin <command> [options]

Commands
  init [dir]              scaffold a leftspin/ app context (never overwrites)
  run <input...>          one run, streamed to stdout, then a metrics line
  agent <message...>      hosted agent workflow: tool calls + final text (hosted only)
  dev                     interactive loop against the same journal
  eval [name...]          run evals/*.jsonl
  call <capability> "prompt"  one model binding: text, or an artifact id and its cost
  bench                   prefix-cache benchmark: harness layout vs naive
  push                    upload this app context to the App Harness (leftspin push --app <id>)
  runs tail <id>          follow a run on a deployment (needs --app and the app key)
  provider set <provider> store an app provider key: openrouter, fal, or <name>
  provider list           list stored provider key names and versions
  usage                   current user + app usage (--window day|week|month)
  pending                 media jobs submitted and not finished (the first question after a crash)
  describe                print the app context and its hashes
  config                  print the resolved provider, model and paths
  help                    this text
  version                 print the version

Options
  --dir <path>            app context directory (default ./leftspin)
  --provider <name>       mock | openai | anthropic  (default: from env, else mock)
  --model <name>          model for this run
  --api-key <key>         provider key (prefer the env var)
  --base-url <url>        override the provider endpoint
  --journal <path>        journal file, or :memory:  (default <dir>/data/journal.db)
  --user <id>             user id for the per-user block
  --playbook <name>       append a playbook to the tail (repeatable)
  --image <path>          attach an image (repeatable); tail block, never the prefix
  --audio <path>          attach an audio file (repeatable)
  --video <path>          attach a clip (repeatable); described by the media provider,
                          or turned into frames by a frameExtractor hook
  --no-video-in           treat the text provider as video-blind, so --video goes
                          through the media provider (docs/MEDIA.md §5 route two)
  --media <name>          media provider: mock | fal | none (default mock)
  --binding <json>        call: run this binding instead of the configured one
  --param <key=value>     call: aspect=16:9, duration_sec=5, voice=…  (repeatable)
  --url <url>             call: the reachable url for the attached file
  --detach                call: submit and return (a media job is minutes)
  --run <id>              call: continue a job the journal already has
  --shape <name>          extract|media|converse|plan|research|transact|ui|batch
  --max-steps <n>         provider calls before the run stops (default 6)
  --max-cost <usd>        money ceiling for one run (default 0.25)
  --max-rounds <n>        agent: model rounds (default 6, max 20)
  --max-tool-calls <n>    agent: tool calls across rounds (default 16, max 100)
  --api <url>             App Harness base URL for init/run/runs/push (default: LEFTSPIN_API)
  --app <id>              app id for init/run/runs/push (or LEFTSPIN_APP)
  --secret-key <sk_…>     app secret for push (prefer LEFTSPIN_SECRET_KEY)
  --app-key <sk_…>        app secret for the control plane: init/runs tail (LEFTSPIN_APP_KEY)
  --publishable-key <pk_…>  app publishable key, needed to create a run (LEFTSPIN_PUBLISHABLE_KEY)
  --dry-run               print what push would upload, send nothing
  --window <day|week|month>   usage: reporting window (default month)
  --iterations <n>        bench: requests per layout (default 20)
  --live                  bench: use the real provider instead of the mock
  --json                  machine-readable output where it makes sense
  -q, --quiet             suppress the streamed text, keep the metrics

Environment
  OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL
  ANTHROPIC_API_KEY / ANTHROPIC_MODEL
  LEFTSPIN_PROVIDER / LEFTSPIN_MODEL / LEFTSPIN_API_KEY
  LEFTSPIN_API / LEFTSPIN_SECRET_KEY / LEFTSPIN_APP_KEY  (push, provider, runs tail)
  LEFTSPIN_APP / LEFTSPIN_APP_KEY / LEFTSPIN_PUBLISHABLE_KEY  (init, run, runs tail)
  OPENROUTER_API_KEY / FAL_KEY / <PROVIDER>_API_KEY / LEFTSPIN_PROVIDER_KEY  (provider set)
  If no env key is set, \`provider set\` reads the key from stdin (piped); it is never echoed.
  LEFTSPIN_USER  (run --hosted: the external user id, default cli:local)
  FAL_KEY / FAL_IMAGE_MODEL / FAL_VIDEO_MODEL / FAL_TTS_MODEL / FAL_STT_MODEL  (--media fal)
  FAL_VIDEO_UNDERSTANDING_MODEL  (--media fal; default fal-ai/video-understanding)
  LEFTSPIN_MEDIA  (mock | fal | none)
  A .env file in the working directory is read if present.

Examples
  leftspin init && leftspin run "find me a flight to Lisbon"
  leftspin init --api https://harness.example.com --app <id> --app-key sk_… --publishable-key pk_…
  OPENAI_API_KEY=sk-... leftspin --provider openai run "hello"
  leftspin run "what is on this receipt?" --image ./receipt.png
  leftspin run "what happens in this clip?" --video ./clip.mp4 --no-video-in --media mock
  leftspin run "generate an image of a cat" --media mock
  leftspin call video_understanding --video ./clip.mp4 "what happens in this clip?"
  leftspin call image "a watercolour cat" --media mock
  leftspin call stt --audio ./note.wav
  leftspin eval && leftspin bench
  leftspin push --app app_... --secret-key sk_...   (needs the App Harness; --dry-run sends nothing)
  leftspin init --api https://api.example.com --app <id> --app-key sk_... --publishable-key pk_...
  OPENROUTER_API_KEY=sk-or-... leftspin provider set openrouter
  FAL_KEY=...</fal-key> leftspin provider set fal       # one Fal key covers media and the Fal text relay
  echo "$GROQ_API_KEY" | leftspin provider set groq      # any OpenAI-compatible provider key
  leftspin provider list
  leftspin usage --window month
  leftspin usage --user user-412 --json
`;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string[]>;
}

const FLAGS_WITH_VALUES = new Set([
  "dir",
  "provider",
  "model",
  "api-key",
  "base-url",
  "journal",
  "user",
  "playbook",
  "shape",
  "max-steps",
  "max-cost",
  "max-rounds",
  "max-tool-calls",
  "iterations",
  "run",
  "limit",
  // Media. A flag missing from this set parses as the literal "true" — which
  // once turned a path into a URL. See the note above.
  "image",
  "audio",
  "video",
  "media",
  // `call`: a custom binding, per-call params, and the url an attachment lives at.
  "binding",
  "param",
  "url",
  // `push` talks to a runtime, so these three take values. A name missing from this
  // set parses as the literal "true", which produces "Failed to parse URL from
  // true/v1/admin/..." — confusing enough to be worth the comment.
  "api",
  "app",
  "secret-key",
  // `init --api` / `runs tail` / `provider` / `usage`: these take values for the
  // same reason the three above do.
  "app-key",
  "publishable-key",
  "window",
]);

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const set = (key: string, value: string): void => {
    flags.set(key, [...(flags.get(key) ?? []), value]);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      set("help", "true");
      continue;
    }
    if (arg === "-q") {
      set("quiet", "true");
      continue;
    }
    if (arg === "--json") {
      set("json", "true");
      continue;
    }
    if (arg === "--live") {
      set("live", "true");
      continue;
    }
    if (arg === "--version") {
      set("version", "true");
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
      if (eq >= 0) {
        set(name, arg.slice(eq + 1));
        continue;
      }
      if (FLAGS_WITH_VALUES.has(name)) {
        const next = argv[i + 1];
        if (next === undefined) throw new Error(`--${name} needs a value`);
        set(name, next);
        i += 1;
        continue;
      }
      set(name, "true");
      continue;
    }
    positional.push(arg);
  }

  const [command = "help", ...rest] = positional;
  return { command, positional: rest, flags };
}

function flag(args: Args, name: string): string | undefined {
  return args.flags.get(name)?.at(-1);
}

function all(args: Args, name: string): string[] {
  return args.flags.get(name) ?? [];
}

function flagNumber(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number, got '${raw}'`);
  return value;
}

async function loadDotenv(): Promise<void> {
  const path = resolve(".env");
  if (!existsSync(path)) return;
  const text = await readFile(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match === null) continue;
    const key = match[1] as string;
    if (process.env[key] !== undefined && process.env[key] !== "") continue;
    process.env[key] = (match[2] as string).replace(/^["']|["']$/g, "");
  }
}

interface Resolved {
  contextDir: string;
  journalPath: string;
  provider: Provider;
  providerName: string;
  note: string | null;
  model?: string;
  media: MediaProvider | undefined;
  mediaName: string;
  blobs: ReturnType<typeof memoryBlobStore> | ReturnType<typeof directoryBlobStore>;
}

function env(name: string): string | undefined {
  const value = process.env[name];
  // An exported-but-empty variable is not a value. `LEFTSPIN_PROVIDER=` should
  // mean "unset", not "unknown provider ''".
  return value === undefined || value.trim() === "" ? undefined : value;
}

function makeProvider(args: Args): { provider: Provider; name: string; note: string | null } {
  const explicit = flag(args, "provider") ?? env("LEFTSPIN_PROVIDER");
  const openaiKey = env("OPENAI_API_KEY");
  const anthropicKey = env("ANTHROPIC_API_KEY");
  const chosen = explicit ?? (openaiKey !== undefined ? "openai" : anthropicKey !== undefined ? "anthropic" : "mock");

  const baseUrl = flag(args, "base-url");
  const model = flag(args, "model") ?? env("LEFTSPIN_MODEL");

  if (chosen === "mock") {
    return { provider: mockProvider(), name: "mock", note: "mock provider: no API key found, replies are canned" };
  }
  if (chosen === "openai") {
    const key = flag(args, "api-key") ?? env("LEFTSPIN_API_KEY") ?? openaiKey;
    if (key === undefined) throw new Error("provider openai needs OPENAI_API_KEY (or --api-key)");
    const endpoint = baseUrl ?? env("OPENAI_BASE_URL");
    return {
      provider: openAICompatibleProvider({
        apiKey: key,
        ...(endpoint === undefined ? {} : { baseUrl: endpoint }),
        ...(model === undefined ? {} : { model }),
      }),
      name: "openai",
      note: null,
    };
  }
  if (chosen === "anthropic") {
    const key = flag(args, "api-key") ?? env("LEFTSPIN_API_KEY") ?? anthropicKey;
    if (key === undefined) throw new Error("provider anthropic needs ANTHROPIC_API_KEY (or --api-key)");
    return {
      provider: anthropicProvider({
        apiKey: key,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(model === undefined ? {} : { model }),
      }),
      name: "anthropic",
      note: null,
    };
  }
  throw new Error(`unknown provider '${chosen}' (expected mock, openai or anthropic)`);
}

/**
 * The media provider. `mock` is the default because it needs no key, no network
 * and produces real files — so `--media` is one flag away from a working demo,
 * and `none` is available for an app that declares no media tools.
 */
function makeMedia(args: Args): { media: MediaProvider | undefined; name: string } {
  const chosen = flag(args, "media") ?? env("LEFTSPIN_MEDIA") ?? "mock";
  if (chosen === "none") return { media: undefined, name: "none" };
  if (chosen === "mock") return { media: mockMediaProvider(), name: "mock" };
  if (chosen === "fal") {
    const key = env("FAL_KEY") ?? env("LEFTSPIN_MEDIA_KEY");
    if (key === undefined) throw new Error("media provider fal needs FAL_KEY (or --media mock)");
    return { media: falMediaProvider({ apiKey: key }), name: "fal" };
  }
  throw new Error(`unknown media provider '${chosen}' (expected mock, fal or none)`);
}

async function resolveAll(args: Args): Promise<Resolved> {
  const contextDir = resolve(flag(args, "dir") ?? CONTEXT_DIR);
  const journalFlag = flag(args, "journal");
  const journalPath = journalFlag ?? (flag(args, "dir") === undefined ? join(CONTEXT_DIR, "data", "journal.db") : join(contextDir, "data", "journal.db"));
  const { provider, name, note } = makeProvider(args);
  const model = flag(args, "model") ?? env("LEFTSPIN_MODEL");
  const { media, name: mediaName } = makeMedia(args);
  // `--no-video-in` lets a local demo take route two (docs/MEDIA.md §5) with a
  // text provider that declares video (the mock). It changes nothing about how the
  // harness resolves a clip; it just tells the CLI to pretend the provider is
  // video-blind, so the media provider has to describe it.
  const textProvider: Provider =
    args.flags.has("no-video-in") && provider.media !== undefined
      ? { ...provider, media: { ...provider.media, video: false } }
      : provider;
  // Bytes live next to the journal, one file per id, so a resumed run can replay
  // an artifact instead of paying for it twice.
  const blobs = journalPath === ":memory:" ? memoryBlobStore() : directoryBlobStore(join(dirname(resolve(journalPath)), "blobs"));
  return {
    contextDir,
    journalPath,
    provider: textProvider,
    providerName: name,
    note,
    ...(model === undefined ? {} : { model }),
    media,
    mediaName,
    blobs,
  };
}

function openStore(path: string): ReturnType<typeof sqliteStore> | ReturnType<typeof memoryStore> {
  return path === ":memory:" ? memoryStore() : sqliteStore({ path: resolve(path) });
}

/** Tools a scaffolded app can actually run, so `init` then `run` is not a stub. */
function demoTools(evals: Map<string, number>): Tool[] {
  void evals;
  return [
    {
      name: "search",
      description: "Search the app's catalogue for flights, hotels and car rentals",
      mode: "idempotent",
      schema: {
        type: "object",
        properties: {
          query: { type: "string", description: 'free-text search, e.g. "Lisbon in May"' },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async run(args) {
        const query = String((args as { query?: unknown }).query ?? "");
        return { query, results: [{ title: `Example result for "${query}"`, price_eur: 89 }] };
      },
    },
  ];
}

/**
 * The binding table for the configured media provider.
 *
 * This is the whole "add a model without touching the library" story from the
 * CLI's side: the defaults are a table, and `--binding` replaces one row. A
 * deployment with no media provider has no bindings, and `call` says exactly
 * that instead of failing somewhere inside a request.
 */
function configuredBindings(resolved: Resolved): ModelBinding[] {
  if (resolved.mediaName === "mock") return mockBindings();
  if (resolved.mediaName === "fal") return falModelBindings();
  return [];
}

/** The mock has no HTTP surface: it answers `mock://` in-process. */
function fetchForMedia(resolved: Resolved, attachments: Attachment[]): typeof fetch | undefined {
  if (resolved.mediaName === "mock" && resolved.media !== undefined) {
    return mockBindingFetch(resolved.media as MockMediaProvider, attachments);
  }
  return undefined;
}

async function buildHarness(
  resolved: Resolved,
  args: Args,
  extra: { mediaBindings?: ModelBinding[]; mediaFetch?: typeof fetch } = {},
): Promise<AppHarness> {
  const context = await loadAppContext(resolved.contextDir);
  const store = openStore(resolved.journalPath);
  const maxSteps = flagNumber(args, "max-steps");
  const maxCost = flagNumber(args, "max-cost");
  const userTools = await loadUserTools(resolved.contextDir, context.toolDecls.map((d) => d.name));
  const harness = await createHarness({
    context,
    provider: resolved.provider,
    store,
    tools: userTools,
    ...(resolved.media === undefined ? {} : { media: resolved.media }),
    blobs: resolved.blobs,
    ...(extra.mediaBindings === undefined ? {} : { mediaBindings: extra.mediaBindings }),
    ...(extra.mediaFetch === undefined ? {} : { mediaFetch: extra.mediaFetch }),
    ...(resolved.model === undefined ? {} : { model: { default: resolved.model } }),
    ...(maxSteps === undefined && maxCost === undefined
      ? {}
      : { limits: { ...(maxSteps === undefined ? {} : { maxSteps }), ...(maxCost === undefined ? {} : { maxCostUsd: maxCost }) } }),
  });
  return harness as AppHarness;
}

/**
 * Handlers are code, so the CLI has to find them. `leftspin.config.ts` next to
 * the context directory is that place — the same file a developer's own backend
 * imports, so the terminal and the server cannot drift.
 */
async function loadUserTools(contextDir: string, declared: string[]): Promise<Tool[]> {
  const root = dirname(contextDir);
  const candidates = [
    join(root, "leftspin.config.ts"),
    join(root, "leftspin.config.js"),
    join(root, "leftspin.config.mjs"),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));

  if (path !== undefined) {
    const module = (await import(pathToFileURL(path).href)) as { default?: { tools?: Tool[] } | Tool[] };
    const exported = module.default;
    const tools = Array.isArray(exported) ? exported : (exported?.tools ?? []);
    return tools;
  }

  const demo = toolsFor(declared);
  const missing = declared.filter((name) => !demo.some((tool) => tool.name === name));
  if (missing.length > 0) {
    throw new Error(
      `no handler for ${missing.join(", ")}. Add leftspin.config.ts next to ${CONTEXT_DIR}/ exporting { tools: [...] }, or remove the declaration.`,
    );
  }
  return demo;
}

function toolsFor(names: string[]): Tool[] {
  const demo = demoTools(new Map());
  return demo.filter((tool) => names.includes(tool.name));
}

const MODALITY_FLAGS: ReadonlyArray<{ name: string; modality: Modality }> = [
  { name: "image", modality: "image" },
  { name: "audio", modality: "audio" },
  { name: "video", modality: "video" },
];

function modalityOfMime(mime: string): Modality | undefined {
  for (const modality of ["image", "audio", "video"] as const) {
    if (MIME_ALLOWLIST[modality].includes(mime)) return modality;
  }
  return undefined;
}

/**
 * Attachments from `--image/--audio/--video`. The extension is a hint and the
 * magic bytes are evidence, so a PNG named `.txt` still works and a text file
 * named `.png` is refused by name.
 */
async function attachmentsFromFlags(args: Args): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const { name, modality } of MODALITY_FLAGS) {
    for (const path of all(args, name)) {
      const absolute = resolve(path);
      let bytes: Uint8Array;
      try {
        bytes = await readFile(absolute);
      } catch (e) {
        throw new HarnessError("media_invalid", `cannot read --${name} '${path}': ${(e as Error).message}`, {
          path: absolute,
        });
      }
      const mime = mimeFromMagic(bytes) ?? mimeFromExtension(absolute);
      if (mime === undefined) {
        throw new HarnessError(
          "media_invalid",
          `cannot tell what '${path}' is: no recognised magic bytes and no known extension. Allowed: ${Object.values(MIME_ALLOWLIST).flat().join(", ")}`,
          { path: absolute },
        );
      }
      if (!MIME_ALLOWLIST[modality].includes(mime)) {
        const actual = modalityOfMime(mime);
        throw new HarnessError(
          "media_invalid",
          `--${name} expects a ${modality}, but '${path}' is ${mime}${actual === undefined ? "" : ` (a ${actual})`}. Allowed for ${modality}: ${MIME_ALLOWLIST[modality].join(", ")}`,
          { path: absolute, mime, modality },
        );
      }
      const size = modality === "image" ? imageSize(bytes) : undefined;
      // A clip's duration is what §8 bills per second, so it is read from the
      // header when the format allows it; otherwise the harness bills the 5 s
      // fallback, which is conservative rather than free.
      const durationMs = modality === "video" ? mp4DurationMs(bytes) : undefined;
      out.push({
        // Content-addressed: the same file twice is the same attachment.
        id: `att_${sha256Hex(bytes).slice(0, 12)}`,
        modality,
        mime,
        name: basename(absolute),
        bytes: bytes.length,
        ...(size === undefined ? {} : { width: size.width, height: size.height }),
        ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
      });
    }
  }
  return out;
}

async function runInput(args: Args, input: string): Promise<RunInput> {
  const user = flag(args, "user");
  const shape = flag(args, "shape") as Shape | undefined;
  const playbooks = all(args, "playbook");
  const attachments = await attachmentsFromFlags(args);
  return {
    input,
    ...(user === undefined ? {} : { user: { id: user } }),
    ...(shape === undefined ? {} : { shape }),
    ...(playbooks.length === 0 ? {} : { playbooks }),
    ...(attachments.length === 0 ? {} : { attachments }),
  };
}

function metricsLine(result: {
  runId: string;
  status: string;
  reason?: string;
  metrics: {
    ttftMs: number | null;
    steps: number;
    tokensIn: number;
    tokensOut: number;
    cacheReadTokens: number;
    llmCostUsd: number;
    mediaCostUsd: number;
    costUsd: number;
    appPrefixHash: string;
  };
}): string {
  const m = result.metrics;
  const totalIn = m.tokensIn + m.cacheReadTokens;
  const hit = totalIn === 0 ? 0 : (m.cacheReadTokens / totalIn) * 100;
  // Media is split out because it is not a token cost and a reader should never
  // have to guess which part of the total came from an image.
  const cost =
    m.mediaCostUsd === 0
      ? `cost $${m.costUsd.toFixed(6)}`
      : `cost $${m.costUsd.toFixed(6)} (llm $${m.llmCostUsd.toFixed(6)} + media $${m.mediaCostUsd.toFixed(6)})`;
  return [
    `run ${result.runId.slice(0, 8)} → ${result.status}${result.reason === undefined ? "" : ` (${result.reason})`}`,
    `  ttft ${m.ttftMs === null ? "-" : `${String(m.ttftMs)}ms`} · ${String(m.steps)} step(s) · in ${String(totalIn)} tok (${String(m.cacheReadTokens)} cached, ${hit.toFixed(0)}% hit) · out ${String(m.tokensOut)}`,
    `  ${cost} · prefix ${m.appPrefixHash.slice(0, 12)}`,
  ].join("\n");
}

async function cmdInit(args: Args, options: { quietNext?: boolean } = {}): Promise<number> {
  const api = flag(args, "api");
  if (api !== undefined) return await cmdInitHosted(args, api);
  const target = resolve(args.positional[0] ?? flag(args, "dir") ?? CONTEXT_DIR);
  if (existsSync(join(target, "app.md"))) {
    process.stdout.write(`leftspin/: app.md already exists — nothing written.\n`);
    return 0;
  }

  await mkdir(join(target, "tools"), { recursive: true });
  await mkdir(join(target, "prompts"), { recursive: true });
  await mkdir(join(target, "evals"), { recursive: true });

  const files: Array<[string, string]> = [
    [
      "app.md",
      `---
name: MyApp
model:
  default: gpt-4o-mini
  scout: gpt-4o-mini
policy:
  guardrails:
    - Never invent prices or availability
  output:
    contract: plain text, at most 3 sentences
---
You are the assistant inside MyApp.

Be brief and concrete. Every price or date you state must come from a tool result
in this run; if a tool fails, say which one failed and offer a retry.
`,
    ],
    [
      "tools/search.yaml",
      `description: Search the app's catalogue for flights, hotels and car rentals
mode: idempotent
schema:
  type: object
  properties:
    query:
      type: string
      description: free-text search, e.g. "Lisbon in May"
  required: [query]
  additionalProperties: false
`,
    ],
    [
      "prompts/refund.md",
      `Refunds are handled by the provider, not by us. Never state an amount.

If the user asks about a refund:
1. Call search with the booking id to find the booking.
2. Tell them the provider processes it and they will see it within 7 days.
3. Do not offer a credit you cannot issue.
`,
    ],
    ['evals/smoke.jsonl', `{"input":"find me a flight to Lisbon","expect":{"text_contains":["Lisbon"]},"tags":["search"]}\n`],
    ["data/.gitignore", "*\n!.gitignore\n"],
  ];

  for (const [rel, content] of files) {
    const path = join(target, rel);
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, content, { flag: "wx" });
    } catch {
      // Existing file: never overwrite a prompt someone wrote.
    }
  }

  process.stdout.write(`Created ${target}
  app.md            the prompt (frontmatter is config)
  tools/search.yaml one declared tool, with a reconciliation mode
  prompts/refund.md a playbook, loaded to the tail only when asked for
  evals/smoke.jsonl golden cases, beside the prompt they test
  data/             the journal (git-ignored)
`);
  if (options.quietNext !== true) {
    process.stdout.write(`
Next:
  leftspin run "find me a flight to Lisbon"    # works with no API key
  OPENAI_API_KEY=sk-... leftspin --provider openai run "hello"
`);
  }
  return 0;
}

/**
 * `init --api`: the same scaffold, pointed at a deployment.
 *
 * It proves the address, the app id and the key before writing anything, because
 * the next command is the one that fails if any of the three is wrong. The key is
 * not written: `hosted.json` holds the address, and the control plane reads
 * LEFTSPIN_APP_KEY at call time.
 */
async function cmdInitHosted(args: Args, api: string): Promise<number> {
  const app = flag(args, "app") ?? env("LEFTSPIN_APP");
  const appKey = flag(args, "app-key") ?? env("LEFTSPIN_APP_KEY") ?? flag(args, "secret-key") ?? env("LEFTSPIN_SECRET_KEY");
  const publishable = flag(args, "publishable-key") ?? env("LEFTSPIN_PUBLISHABLE_KEY");

  if (app === undefined) {
    throw new HarnessError("config_invalid", "init --api needs --app <id> (or LEFTSPIN_APP). Ask the operator for the app id.");
  }
  if (appKey === undefined) {
    throw new HarnessError("config_invalid", "init --api needs --app-key sk_… (or LEFTSPIN_APP_KEY). That is the secret key printed when the app was created — not the publishable key.");
  }

  const overview = await validateHosted({ api, app, appKey });
  const target = resolve(args.positional[0] ?? flag(args, "dir") ?? CONTEXT_DIR);
  const path = await writeHostedConfig(target, {
    api: api.replace(/\/+$/, ""),
    app,
    ...(publishable === undefined ? {} : { publishable_key: publishable }),
  });

  // The same files a local init writes: a hosted app still has a context.
  const scaffoldArgs: Args = { ...args, flags: new Map([...args.flags].filter(([name]) => name !== "api")) };
  await cmdInit(scaffoldArgs, { quietNext: true });

  process.stdout.write(`\nHosted\n  api        ${api.replace(/\/+$/, "")}\n  app        ${app}\n  context    ${path}\n`);
  if (typeof overview.runs === "number") process.stdout.write(`  so far     ${String(overview.runs)} run(s) on this app\n`);
  if (publishable === undefined) {
    process.stdout.write("  note: no --publishable-key, so `run` cannot create a run as a user yet (the secret key cannot).\n");
  }
  process.stdout.write(`\nNext:\n  export LEFTSPIN_APP_KEY=sk_…    # once per shell; never in a file\n  leftspin run "find me a flight to Lisbon"\n  leftspin runs tail <run-id> --app ${app}\n`);
  return 0;
}

async function cmdRun(args: Args): Promise<number> {
  const input = args.positional.join(" ");
  if (input.trim() === "") throw new Error('run needs input, e.g. leftspin run "find me a flight"');

  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  if (hosted !== null && !args.flags.has("local")) return await runHosted(args, hosted, input);

  const resolved = await resolveAll(args);
  if (resolved.note !== null) process.stderr.write(`note: ${resolved.note}\n`);
  const harness = await buildHarness(resolved, args);
  const quiet = args.flags.has("quiet");

  const onEvent = (event: Event): void => {
    if (quiet) return;
    if (event.t === "text.delta") process.stdout.write(event.text);
    if (event.t === "tool.call") process.stdout.write(`\n[tool] ${event.name} ${JSON.stringify(event.args)}\n`);
    if (event.t === "tool.result") process.stdout.write(`[result] ${event.ok ? "ok" : `error: ${String(event.error)}`}\n`);
    if (event.t === "media.generated") {
      const d = event.data;
      // Understanding a clip produces text, not an artifact: printing it as one
      // would claim bytes that were never written.
      if (d.tool === VIDEO_DESCRIBE) {
        process.stdout.write(
          `[video] ${d.id} described · ${d.provider}/${d.model} · $${(d.costMicroUsd / 1_000_000).toFixed(6)}\n`,
        );
        return;
      }
      process.stdout.write(
        `[artifact] ${d.id} ${d.modality} (${d.mime}) · ${d.provider}/${d.model} · $${(d.costMicroUsd / 1_000_000).toFixed(6)}${d.tool === undefined ? "" : ` · ${d.tool}`}\n`,
      );
    }
  };

  const result = await harness.run(await runInput(args, input), { onEvent });
  harness.close?.();
  if (!quiet) process.stdout.write("\n");
  process.stdout.write(`${metricsLine(result)}\n`);
  return result.status === "ok" ? 0 : 1;
}

/** `--param key=value`, repeatable, typed where the value obviously is. */
function callParams(args: Args): BindingParams | undefined {
  const params: BindingParams = {};
  const extras: Record<string, unknown> = {};
  const typed = (raw: string): string | number | boolean => {
    if (raw === "true") return true;
    if (raw === "false") return false;
    const asNumber = Number(raw);
    return raw.trim() !== "" && Number.isFinite(asNumber) ? asNumber : raw;
  };
  for (const entry of all(args, "param")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error(`--param expects key=value, got '${entry}'`);
    const key = entry.slice(0, eq);
    const value = typed(entry.slice(eq + 1));
    if (key === "duration_sec" || key === "bill_seconds") params[key] = Number(value);
    else if (key === "duration") params.duration = value as string | number;
    else if (key === "aspect") params.aspect = String(value);
    else if (key === "detailed") params.detailed = value === true;
    else extras[key] = value;
  }
  if (Object.keys(extras).length > 0) params.extras = extras;
  return Object.keys(params).length === 0 ? undefined : params;
}

/** A binding from `--binding <json>`: the whole vendor, on the command line. */
function bindingFromFlag(raw: string | undefined): ModelBinding | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (e) {
    throw new HarnessError("config_invalid", `--binding is not JSON: ${(e as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HarnessError("config_invalid", "--binding must be a JSON object (docs/MODEL_BINDINGS.md §2)");
  }
  return assertBinding(parsed as ModelBinding);
}

/** `3`, `0.05`, `1` — a quantity a reader can check against the price beside it. */
function quantityOf(value: number): string {
  return String(Number(value.toFixed(3)));
}

/** "1 image", "3 seconds", "0.05 minutes" — the unit, in the sentence a human reads. */
function unitLabel(unit: BillingUnit, quantity: number): string {
  const [one, many]: [string, string] =
    unit === "image"
      ? ["image", "images"]
      : unit === "megapixel"
        ? ["megapixel", "megapixels"]
        : unit === "second"
          ? ["second", "seconds"]
          : unit === "minute"
            ? ["minute", "minutes"]
            : unit === "job"
              ? ["job", "jobs"]
              : ["kchar", "kchar"];
  return quantity === 1 ? one : many;
}

/**
 * `leftspin call <capability> "prompt"` — one binding call, printed.
 *
 * It goes through `harness.invoke`, so it is journaled like a media tool: the
 * artifact lands in the blob store beside the journal, and the cost is the
 * binding's own `unit × price`, not a guess. `--binding` replaces the row, which
 * is the same thing an app does in `mediaBindings` — no code change either way.
 */
async function cmdCall(args: Args): Promise<number> {
  const [raw, ...rest] = args.positional;
  if (raw === undefined) throw new Error(`call needs a capability: ${MODEL_CAPABILITIES.join(" | ")}`);
  if (!(MODEL_CAPABILITIES as readonly string[]).includes(raw)) {
    throw new Error(`unknown capability '${raw}' (expected ${MODEL_CAPABILITIES.join(", ")})`);
  }
  const capability = raw as ModelCapability;
  const prompt = rest.join(" ");
  const resolved = await resolveAll(args);

  const declaredAll = await attachmentsFromFlags(args);
  // A binding takes a *url*, never bytes. The mock mints one for itself; any other
  // provider needs `--url` (a runtime mints a signed artifact url), and without it
  // the executor refuses before the first fetch — which is the point of the guard.
  const url = flag(args, "url");
  // Every declared input gets a url the same way: `--url` for the first, the mock's own
  // scheme for the rest. A binding with an array field takes all of them.
  const withUrls = (items: Attachment[]): Attachment[] =>
    items.map((item, index) => ({
      ...item,
      ...(index === 0 && url !== undefined
        ? { url }
        : resolved.mediaName === "mock"
          ? { url: `mock://artifact/${item.id}` }
          : {}),
    }));
  const attachments = withUrls(declaredAll);
  const attachment = attachments[0];

  const custom = bindingFromFlag(flag(args, "binding"));
  const params = callParams(args);
  const mediaFetch = fetchForMedia(resolved, attachments);
  const harness = await buildHarness(resolved, args, {
    ...(custom === undefined ? { mediaBindings: configuredBindings(resolved) } : {}),
    ...(mediaFetch === undefined ? {} : { mediaFetch }),
  });
  const invoke = harness.invoke;
  if (invoke === undefined) {
    harness.close?.();
    throw new HarnessError("media_unsupported", "this SDK cannot invoke a binding");
  }

  const maxCost = flag(args, "max-cost");
  const run = flag(args, "run");
  const result = await invoke.call(harness, capability, {
    ...(prompt === "" ? {} : { prompt }),
    ...(attachment === undefined ? {} : { attachment }),
    ...(attachments.length > 1 ? { attachments } : {}),
    ...(params === undefined ? {} : { params }),
    ...(custom === undefined ? {} : { binding: custom }),
    // `--run` continues a job the journal already has; `--detach` starts one and
    // returns instead of holding the terminal for five minutes.
    ...(run === undefined ? {} : { runId: run }),
    ...(args.flags.has("detach") ? { wait: false } : {}),
    ...(maxCost === undefined ? {} : { budget: { maxCostUsd: Number(maxCost) } }),
  });
  harness.close?.();

  if (result.status === "pending") {
    const money = `$${((result.estimateMicros ?? result.costMicros) / 1_000_000).toFixed(3)}`;
    if (args.flags.has("json")) {
      process.stdout.write(`${JSON.stringify({ run_id: result.runId, status: "pending", job: result.job, estimate_micros: result.estimateMicros ?? result.costMicros }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      `pending  ${result.runId}\n` +
        `  ${result.provider}/${result.model} · ${result.unit} · ~${money} estimated\n` +
        `  leftspin call ${capability} --run ${result.runId}   # keep waiting\n` +
        `  leftspin pending                                     # everything still out\n`,
    );
    return 0;
  }

  if (args.flags.has("json")) {
    // The runtime's terminal shape, docs/MODEL_BINDINGS.md §5.
    process.stdout.write(
      `${JSON.stringify(
        {
          ...(result.text === undefined ? {} : { text: result.text }),
          ...(result.artifactId === undefined ? {} : { artifact_id: result.artifactId }),
          modality: capabilityModality(capability, attachment),
          provider: result.provider,
          model: result.model,
          unit: result.unit,
          quantity: result.quantity,
          cost_micros: result.costMicros,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const money = `$${(result.costMicros / 1_000_000).toFixed(6)}`;
  const lines = [
    `${result.provider}/${result.model} · ${capability} · ${quantityOf(result.quantity)} ${unitLabel(result.unit, result.quantity)} · ${money}${result.replayed ? " · replayed" : ""}`,
  ];
  if (result.text !== undefined) lines.push(result.text);
  if (result.artifactId !== undefined) {
    lines.push(`artifact ${result.artifactId} ${result.mime ?? ""}${result.url === undefined ? "" : ` · ${result.url}`}`.trimEnd());
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function cmdPending(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  const harness = await buildHarness(resolved, args);
  const pending = harness.pending;
  if (pending === undefined) {
    harness.close?.();
    throw new HarnessError("media_unsupported", "this SDK cannot read its journal");
  }
  const rows = await pending.call(harness, { limit: Number(flag(args, "limit") ?? 50) });
  harness.close?.();
  if (rows.length === 0) {
    process.stdout.write("nothing pending\n");
    return 0;
  }
  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  for (const row of rows) {
    const age = row.ageMs === undefined ? "" : ` · ${String(Math.round(row.ageMs / 1000))}s`;
    process.stdout.write(`${row.runId.slice(0, 8)}  ${row.capability ?? "?"} ${row.model ?? ""}${age}\n`);
  }
  process.stdout.write(`\nresume: leftspin call <capability> --run <id>\n`);
  return 0;
}

async function cmdDev(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  if (resolved.note !== null) process.stderr.write(`note: ${resolved.note}\n`);
  const harness = await buildHarness(resolved, args);
  process.stdout.write(
    `leftspin dev — ${resolved.providerName}, journal ${resolved.journalPath}\n(/quit to exit, /new for a fresh run)\n\n`,
  );

  // Iterating the interface, not `question()`: question() never settles once
  // stdin closes, which hangs the process instead of exiting.
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    for await (const raw of rl) {
      const text = raw.trim();
      if (text === "" || text === "/quit" || text === "/exit") break;
      if (text === "/new") {
        process.stdout.write("ok, the next turn starts a new run\n");
        continue;
      }
      const result = await harness.run(await runInput(args, text), {
        onEvent: (event) => {
          if (event.t === "text.delta") process.stdout.write(event.text);
        },
      });
      process.stdout.write(`\n${metricsLine(result)}\n> `);
    }
  } finally {
    rl.close();
    harness.close?.();
  }
  return 0;
}

async function cmdEval(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  if (resolved.note !== null) process.stderr.write(`note: ${resolved.note}\n`);
  const context = await loadAppContext(resolved.contextDir);

  const wanted = args.positional.length === 0 ? context.evals : args.positional;
  if (wanted.length === 0) throw new Error(`no evals found — add ${join(resolved.contextDir, "evals", "smoke.jsonl")}`);

  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const harness =
    hosted !== null && !args.flags.has("local")
      ? ((await hostedHarness(hosted, {
          publishableKey: flag(args, "publishable-key") ?? env("LEFTSPIN_PUBLISHABLE_KEY"),
          externalUserId: flag(args, "user") ?? env("LEFTSPIN_USER") ?? "cli:eval",
        })) as unknown as Harness)
      : await buildHarness(resolved, args);
  let failed = 0;
  const reports = [];

  for (const name of wanted) {
    const path = join(resolved.contextDir, "evals", `${name}.jsonl`);
    const cases = await loadEvalCases(path);
    const report = await runEvals(harness, cases, { file: path });
    reports.push(report);
    failed += report.total - report.passed;
  }

  harness.close?.();
  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
  } else {
    process.stdout.write(`${reports.map(formatEvalReport).join("\n\n")}\n`);
  }
  return failed === 0 ? 0 : 1;
}

async function cmdBench(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  const live = args.flags.has("live") === true;
  if (live && resolved.providerName === "mock") {
    throw new Error("--live needs a real provider: set OPENAI_API_KEY or ANTHROPIC_API_KEY");
  }
  if (!live && resolved.providerName !== "mock") {
    process.stderr.write("note: using the mock provider; pass --live to measure a real API\n");
  }
  const context = await loadAppContext(resolved.contextDir);
  const model = resolved.model ?? context.model.default ?? resolved.provider.defaultModel ?? "mock";
  const iterations = flagNumber(args, "iterations") ?? 20;

  const report = await bench({
    context,
    provider: live ? resolved.provider : mockProvider(),
    model,
    iterations,
  });

  if (args.flags.has("json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${formatBenchReport(report)}\n`);
  return 0;
}

async function cmdPush(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  const context = await loadAppContext(resolved.contextDir);
  const plan = buildCachePlan(context, { input: "" }, { maxUserBlockChars: 4000 });

  // A hosted context (`leftspin init --api`) carries the address and app id; the push key
  // is `LEFTSPIN_APP_KEY` (or `LEFTSPIN_SECRET_KEY`). Flags override both.
  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const api = (flag(args, "api") ?? env("LEFTSPIN_API") ?? hosted?.api ?? "http://localhost:8080").replace(/\/+$/, "");
  const app = flag(args, "app") ?? env("LEFTSPIN_APP") ?? hosted?.app;
  const secret =
    flag(args, "secret-key") ??
    env("LEFTSPIN_SECRET_KEY") ??
    flag(args, "app-key") ??
    env("LEFTSPIN_APP_KEY");
  const dryRun = args.flags.has("dry-run");

  // The runtime takes normalised JSON, not YAML: it has no YAML parser by design,
  // so the file format stays a property of this side of the boundary. That is also
  // why the spec is built from the *loaded* context — what is uploaded is exactly
  // what `describe` printed, not a second reading of the same files.
  const spec = {
    system: context.systemPrompt,
    policy: context.policy,
    examples: context.examples,
    tools: context.toolDecls.map((decl) => ({
      name: decl.name,
      description: decl.description,
      schema: decl.schema,
      mode: context.toolModes[decl.name] ?? "idempotent",
      hot: decl.hot === true,
      ...(decl.executor === undefined ? {} : { executor: decl.executor }),
      ...(decl.endpoint === undefined ? {} : { endpoint: decl.endpoint }),
      ...(decl.secret === undefined ? {} : { secret: decl.secret }),
      ...(decl.timeout_ms === undefined ? {} : { timeout_ms: decl.timeout_ms }),
      ...(decl.max_result_bytes === undefined ? {} : { max_result_bytes: decl.max_result_bytes }),
      ...(decl.approval === undefined ? {} : { approval: decl.approval }),
      ...(decl.cost_micros === undefined ? {} : { cost_micros: decl.cost_micros }),
    })),
    playbooks: Object.fromEntries(context.playbooks),
    model: context.model,
  };

  if (dryRun) {
    process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
    process.stdout.write(
      `\nprefix    ${plan.appPrefix.hash.slice(0, 16)} · ~${String(plan.appPrefix.tokensEst)} tokens · ${String(spec.tools.length)} tool(s)\n`,
    );
    return 0;
  }

  if (app === undefined) {
    throw new HarnessError(
      "config_invalid",
      "push needs --app <app-id> (or LEFTSPIN_APP, or a leftspin/hosted.json from `leftspin init --api`).",
    );
  }
  if (secret === undefined) {
    throw new HarnessError(
      "config_invalid",
      "push needs --secret-key sk_… (or LEFTSPIN_APP_KEY / LEFTSPIN_SECRET_KEY).",
    );
  }

  const res = await fetch(`${api}/v1/admin/apps/${app}/context`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": secret },
    body: JSON.stringify({ spec, activate: true }),
  });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write(`error [push_failed]: ${String(res.status)} ${text.slice(0, 400)}\n`);
    return 1;
  }

  const body = JSON.parse(text) as {
    version: number;
    created: boolean;
    active: boolean;
    app_prefix_hash: string;
    prefix_tokens_est: number;
    tools_inline: number;
    tools_declared: number;
  };
  process.stdout.write(
    [
      `pushed    ${String(body.version)}${body.created ? "" : " (unchanged — this exact context was already a version)"}${body.active ? " · active" : ""}`,
      `prefix    ${body.app_prefix_hash.slice(0, 16)} · ~${String(body.prefix_tokens_est)} tokens`,
      `tools     ${String(body.tools_inline)} inline, ${String(body.tools_declared)} declared`,
      "",
      "next      leftspin run \"…\" — the run will record this version and prefix; tail it with runs tail",
    ].join("\n") + "\n",
  );
  return 0;
}

/** A modality list, with the ones the provider refuses named as failing closed. */
function capsOf(caps: { image: boolean; audio: boolean; video: boolean }): string {
  const native = (["image", "audio", "video"] as const).filter((m) => caps[m]);
  const closed = (["image", "audio", "video"] as const).filter((m) => !caps[m]);
  return native.length === 0 ? "text only" : `${native.join(" ")}${closed.length === 0 ? "" : ` (${closed.join(", ")} fails closed)`}`;
}

/** What a provider takes, in one line: native modalities, and what fails closed. */
function inputCapabilityLine(provider: Provider): string {
  const caps = provider.media;
  if (caps === undefined) return "text only";
  const native = (["image", "audio", "video"] as const).filter((modality) => caps[modality]);
  const closed = (["image", "audio", "video"] as const).filter((modality) => !caps[modality]);
  if (native.length === 0) return "text only";
  return `${native.join(" ")} in${closed.length === 0 ? "" : ` · ${closed.join(" ")} fails closed`}`;
}

function mediaCapabilityLine(name: string, capabilities: MediaCapabilities | undefined): string {
  if (capabilities === undefined) return `${name}: none configured`;
  const ops = (["image", "video", "transcribe", "speech"] as const).filter((op) => capabilities[op]);
  // `understand` is the route that makes video input work (§5 route two), so it
  // is listed with the operations it is priced beside.
  const extra = capabilities.videoUnderstanding ? " understand-video" : "";
  return `${name}: ${ops.length === 0 ? "no operations" : ops.join(" ")}${extra}`;
}

/** One line per binding: what a deployment can do, and what it costs per unit. */
function bindingTable(bindings: ModelBinding[]): string[] {
  if (bindings.length === 0) return ["  (none — configure a media provider, or pass mediaBindings)"];
  return summarizeBindings(bindings).map((summary) => {
    const availability = summary.available ? "" : `  unavailable (${summary.reason ?? "unknown"})`;
    return `  ${summary.capability.padEnd(20)} ${`${summary.provider}/${summary.model}`.padEnd(38)} ${summary.transport.padEnd(6)} ${summary.unit.padEnd(7)} ${String(summary.price_micros_per_unit).padStart(6)} \u00b5$/unit${availability}`;
  });
}

async function cmdDescribe(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  const context = await loadAppContext(resolved.contextDir);
  const plan = buildCachePlan(context, { input: "" }, { maxUserBlockChars: 4000 });
  const attachments = await attachmentsFromFlags(args);

  const lines = [
    `context   ${context.dir}`,
    `config    ${context.configHash.slice(0, 16)} (${String(context.toolDecls.length)} tool(s), ${String(context.playbooks.size)} playbook(s))`,
    `prompt    ${String(context.systemPrompt.length)} chars`,
    `prefix    ${plan.appPrefix.hash.slice(0, 16)} · ~${String(plan.appPrefix.tokensEst)} tokens`,
    `policy    ${Object.keys(context.policy).length === 0 ? "(none)" : Object.keys(context.policy).join(", ")}`,
    // Media: what each provider takes, and how many attachments this command was
    // given. The prefix above is identical with and without them — that is the
    // invariant, not a coincidence. The matrix comes from the adapters' own
    // capability constants, so it cannot drift from what they enforce.
    `media     openai: ${capsOf(OPENAI_MEDIA)}`,
    `          anthropic: ${capsOf(ANTHROPIC_MEDIA)}`,
    `          mock: ${capsOf(MOCK_MEDIA)}`,
    `          provider: ${mediaCapabilityLine(resolved.mediaName, resolved.media?.capabilities)}`,
    `          text: ${resolved.providerName} — ${inputCapabilityLine(resolved.provider)}`,
    `attached  ${String(attachments.length)}${attachments.length === 0 ? "" : ` (${attachments.map((a) => `${a.name ?? a.id} ${a.mime}`).join(", ")})`}`,
    "",
    "bindings:  (the local equivalent of the App Harness's GET /v1/models — `leftspin call <capability>`)",
    ...bindingTable(configuredBindings(resolved)),
    "tools:",
    ...context.toolDecls.map((decl) => {
      const mode = context.toolModes[decl.name] ?? "idempotent (default)";
      const inline = plan.inlineTools.includes(decl.name) ? "inline" : "catalogue";
      return `  ${decl.name.padEnd(18)} ${mode.padEnd(16)} ${inline}`;
    }),
    "",
    "playbooks:",
    ...[...context.playbooks.keys()].map((name) => `  ${name}`),
    "",
    `evals:     ${context.evals.join(", ") || "(none)"}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  if (args.flags.has("json")) {
    const models = summarizeBindings(configuredBindings(resolved));
    process.stdout.write(`${JSON.stringify({ plan, context, models }, null, 2)}\n`);
  }
  return 0;
}

async function cmdConfig(args: Args): Promise<number> {
  const resolved = await resolveAll(args);
  const context = await loadAppContext(resolved.contextDir).catch(() => null);
  const lines = [
    `provider  ${resolved.providerName}${resolved.note === null ? "" : " (fallback)"}`,
    `model     ${resolved.model ?? context?.model.default ?? resolved.provider.defaultModel ?? "(provider default)"}`,
    `context   ${resolved.contextDir}${context === null ? " (missing — run leftspin init)" : ""}`,
    `journal   ${resolved.journalPath}`,
    `pricing   in ${String(resolved.provider.pricing.inputPerMTok)}/Mtok · cached ${String(resolved.provider.pricing.cachedInputPerMTok)}/Mtok · out ${String(resolved.provider.pricing.outputPerMTok)}/Mtok`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  await loadDotenv();
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }

  if (args.command === "version" || args.command === "--version" || args.flags.has("version")) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (args.flags.has("help") || args.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }

  try {
    switch (args.command) {
      case "init":
        return await cmdInit(args);
      case "run":
        return await cmdRun(args);
      case "agent":
        return await cmdAgent(args);
      case "dev":
        return await cmdDev(args);
      case "eval":
        return await cmdEval(args);
      case "call":
        return await cmdCall(args);
      case "bench":
        return await cmdBench(args);
      case "push":
        return await cmdPush(args);
      case "runs":
        return await cmdRuns(args);
      case "provider":
        return await cmdProvider(args);
      case "usage":
        return await cmdUsage(args);
      case "pending":
        return await cmdPending(args);
      case "describe":
        return await cmdDescribe(args);
      case "config":
        return await cmdConfig(args);
      default:
        process.stderr.write(`unknown command '${args.command}'\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (isHarnessError(e)) {
      process.stderr.write(`error [${e.code}]: ${e.message}\n`);
      return 1;
    }
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;

/**
 * `leftspin agent "<message>"` — the hosted `agent` workflow: a bounded model ↔
 * tool loop on the deployment, printing each tool call and its result. It needs
 * `hosted.json` (or --api/--app plus a publishable key); the local loop is `run`.
 */
async function cmdAgent(args: Args): Promise<number> {
  const message = args.positional.join(" ");
  if (message.trim() === "") throw new Error('agent needs a message, e.g. leftspin agent "book me a flight"');

  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const api = (flag(args, "api") ?? env("LEFTSPIN_API") ?? hosted?.api)?.replace(/\/+$/, "");
  const app = flag(args, "app") ?? env("LEFTSPIN_APP") ?? hosted?.app ?? "(app)";
  if (api === undefined) {
    throw new HarnessError(
      "config_invalid",
      "agent needs a hosted deployment — run `leftspin init --api <url> --app <id> --app-key sk_… --publishable-key pk_…` or pass --api and --app. The agent workflow runs on the App Harness; use `leftspin run` for the local loop.",
    );
  }
  const remote = await hostedHarness(
    { api, app, ...(hosted?.publishable_key === undefined ? {} : { publishable_key: hosted.publishable_key }) },
    {
      publishableKey: flag(args, "publishable-key") ?? env("LEFTSPIN_PUBLISHABLE_KEY"),
      externalUserId: flag(args, "user") ?? env("LEFTSPIN_USER") ?? "cli:local",
      workflow: "agent",
    },
  );
  const quiet = args.flags.has("quiet");
  const maxRounds = flagNumber(args, "max-rounds");
  const maxToolCalls = flagNumber(args, "max-tool-calls");

  let printed = false;
  const result = await remote.agent(message, {
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
    onEvent: (event) => {
      if (event.t === "text.delta") {
        printed = true;
        if (!quiet) process.stdout.write(event.text);
      }
      if (quiet) return;
      if (event.t === "tool.call") {
        const executor = event.executor === undefined ? "" : ` ${event.executor}`;
        const mode = event.mode === undefined ? "" : `/${event.mode}`;
        process.stdout.write(`\n[tool] ${event.name}${executor}${mode} ${JSON.stringify(event.args)}\n`);
      }
      if (event.t === "tool.completed") process.stdout.write(`[result] ok\n`);
      if (event.t === "tool.failed") process.stdout.write(`[result] error: ${event.error}\n`);
    },
  });
  const output = result.output as { text?: string; tool_calls?: unknown[] } | null | undefined;
  if (!printed && !quiet && typeof output?.text === "string" && output.text !== "") {
    process.stdout.write(output.text);
    printed = true;
  }
  if (!quiet && printed) process.stdout.write("\n");

  const calls = Array.isArray(output?.tool_calls) ? output.tool_calls.length : 0;
  const waiting = result.status === "waiting" ? " · waiting on a client tool call or approval" : "";
  process.stdout.write(
    [
      `run ${result.runId} · ${result.status}${waiting} · $${result.metrics.costUsd.toFixed(6)}`,
      `  on ${api}, app ${app} · ${String(calls)} tool call(s)`,
      ...(result.status === "waiting"
        ? ["  answer client tool calls with RemoteHarness.submitToolResult (docs/AGENT_TOOL_CALLS.md)"]
        : []),
      `  tail: leftspin runs tail ${result.runId} --app ${app}`,
      "",
    ].join("\n"),
  );
  return result.status === "ok" || result.status === "waiting" ? 0 : 1;
}

/**
 * `run` against a deployment: a publishable key, a user id, and the run id the
 * deployment assigns. The tail hint is the point — a run outlives the terminal.
 */
async function runHosted(args: Args, hosted: { api: string; app: string; publishable_key?: string }, input: string): Promise<number> {
  const remote = await hostedHarness(hosted, {
    publishableKey: flag(args, "publishable-key") ?? env("LEFTSPIN_PUBLISHABLE_KEY"),
    externalUserId: flag(args, "user") ?? env("LEFTSPIN_USER") ?? "cli:local",
  });
  const quiet = args.flags.has("quiet");

  const result = await remote.run(
    { input },
    {
      onEvent: (event) => {
        if (quiet) return;
        if (event.t === "text.delta") process.stdout.write(event.text);
      },
    },
  );
  if (!quiet) process.stdout.write("\n");

  process.stdout.write(
    [
      `run ${result.runId} · ${result.status} · $${result.metrics.costUsd.toFixed(6)}`,
      `  on ${hosted.api}, app ${hosted.app}`,
      `  tail: leftspin runs tail ${result.runId} --app ${hosted.app}`,
      "",
    ].join("\n"),
  );
  return result.status === "ok" ? 0 : 1;
}

/** Map a provider name to the `app_secrets` name the engine reads for it. */
function providerSecretName(provider: string): string {
  const key = provider.trim().toLowerCase();
  if (key === "") {
    throw new HarnessError("config_invalid", "provider set needs a provider: openrouter, fal, or <name>.");
  }
  if (key === "openrouter" || key === "text" || key === "llm") return "llm_api_key";
  if (key === "fal") return "fal_api_key";
  return key.endsWith("_api_key") ? key : `${key}_api_key`;
}

/** Conventional env vars for a provider key, then the generic fallback. */
function providerKeyFromEnv(provider: string): string | undefined {
  const key = provider.trim().toLowerCase();
  const candidates: string[] = [];
  if (key === "openrouter" || key === "text" || key === "llm") candidates.push("OPENROUTER_API_KEY");
  else if (key === "fal") candidates.push("FAL_KEY");
  else candidates.push(`${key.replace(/[^a-z0-9]+/g, "_").toUpperCase()}_API_KEY`);
  candidates.push("LEFTSPIN_PROVIDER_KEY");
  for (const name of candidates) {
    const value = env(name);
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

async function readStdinValue(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  const value = Buffer.concat(chunks).toString("utf8").trim();
  return value === "" ? undefined : value;
}

/** Resolve API + app (+ app key) from flags, env, then leftspin/hosted.json. */
async function hostedTarget(
  args: Args,
  need: { app: boolean; appKey: boolean },
): Promise<{ api: string; app?: string; appKey?: string }> {
  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const api = (flag(args, "api") ?? env("LEFTSPIN_API") ?? hosted?.api ?? "http://localhost:8080").replace(/\/+$/, "");
  const app = flag(args, "app") ?? env("LEFTSPIN_APP") ?? hosted?.app;
  const appKey =
    flag(args, "app-key") ??
    env("LEFTSPIN_APP_KEY") ??
    flag(args, "secret-key") ??
    env("LEFTSPIN_SECRET_KEY");
  if (need.app && app === undefined) {
    throw new HarnessError(
      "config_invalid",
      "needs --app <id> (or LEFTSPIN_APP, or a leftspin/hosted.json from `leftspin init --api`).",
    );
  }
  if (need.appKey && appKey === undefined) {
    throw new HarnessError(
      "config_invalid",
      "needs --app-key sk_… (or LEFTSPIN_APP_KEY). The publishable key cannot manage provider keys.",
    );
  }
  return { api, ...(app === undefined ? {} : { app }), ...(appKey === undefined ? {} : { appKey }) };
}

/**
 * `provider set <provider>` — store the app's own provider key on the deployment
 * (`llm_api_key` for openrouter, `fal_api_key` for fal, `<name>_api_key` otherwise).
 * The value comes from the conventional env var or stdin and is never echoed.
 */
async function cmdProvider(args: Args): Promise<number> {
  const sub = args.positional[0];
  if (sub !== "set" && sub !== "list") {
    throw new Error("usage: leftspin provider set <provider> | leftspin provider list");
  }
  const target = await hostedTarget(args, { app: true, appKey: true });
  const api = target.api;
  const app = target.app as string;
  const appKey = target.appKey as string;
  const jsonOut = args.flags.has("json");

  if (sub === "list") {
    const secrets = await listAppSecrets({ api, app, appKey });
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify({ app, secrets }, null, 2)}\n`);
      return 0;
    }
    if (secrets.length === 0) {
      process.stdout.write(`no provider keys stored for app ${app} on ${api}\n`);
      process.stdout.write(`next: leftspin provider set openrouter   (or: provider set fal)\n`);
      return 0;
    }
    process.stdout.write(`provider keys for app ${app} on ${api}\n`);
    for (const secret of secrets) {
      process.stdout.write(
        `  ${secret.name.padEnd(20)} v${String(secret.key_version)}  ${secret.updated_at}${secret.legacy === true ? "  (legacy)" : ""}\n`,
      );
    }
    return 0;
  }

  const provider = args.positional[1];
  if (provider === undefined) {
    throw new HarnessError(
      "config_invalid",
      "usage: leftspin provider set <openrouter|fal|<name>>  (key from env or piped stdin)",
    );
  }
  const name = providerSecretName(provider);
  let value = providerKeyFromEnv(provider);
  if (value === undefined) value = await readStdinValue();
  if (value === undefined) {
    const key = provider.trim().toLowerCase();
    const hint =
      key === "fal"
        ? "FAL_KEY (the `key_id:key_secret` string)"
        : key === "openrouter" || key === "text" || key === "llm"
          ? "OPENROUTER_API_KEY"
          : `${key.replace(/[^a-z0-9]+/g, "_").toUpperCase()}_API_KEY or LEFTSPIN_PROVIDER_KEY`;
    throw new HarnessError(
      "config_invalid",
      `provider set needs the key: set ${hint}, or pipe it: echo "$KEY" | leftspin provider set ${provider}`,
    );
  }
  const result = await putAppSecret({ api, app, appKey, name, value });
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ app, name: result.name, key_version: result.key_version }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`stored   ${result.name} for app ${app} · key version ${String(result.key_version)}\n`);
  if (result.name === "llm_api_key") {
    process.stdout.write(`next     the app can call text now (leftspin run \"…\", or POST /v1/chat/completions)\n`);
  } else if (result.name === "fal_api_key") {
    process.stdout.write(
      `next     media works with this key; for text through Fal set app config {"llm":{"provider":"fal"}}\n`,
    );
  } else {
    process.stdout.write(`next     the app reads the secret named ${result.name}\n`);
  }
  return 0;
}

function usd(micros: number): string {
  const value = Number.isFinite(micros) ? micros / 1_000_000 : 0;
  return `$${value.toFixed(6)}`;
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit] as string}`;
}

/** `usage` — the app's plan/caps/spend plus the selected end user's usage window. */
async function cmdUsage(args: Args): Promise<number> {
  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const api = (flag(args, "api") ?? env("LEFTSPIN_API") ?? hosted?.api ?? "http://localhost:8080").replace(/\/+$/, "");
  const app = flag(args, "app") ?? env("LEFTSPIN_APP") ?? hosted?.app;
  const publishableKey =
    flag(args, "publishable-key") ?? env("LEFTSPIN_PUBLISHABLE_KEY") ?? hosted?.publishable_key;
  if (publishableKey === undefined || publishableKey === "") {
    throw new HarnessError(
      "config_invalid",
      "usage needs a publishable key — pass --publishable-key pk_…, set LEFTSPIN_PUBLISHABLE_KEY, or re-run `leftspin init --api` with it.",
    );
  }
  const externalUserId = flag(args, "user") ?? env("LEFTSPIN_USER") ?? "cli:local";
  const windowName = (flag(args, "window") ?? "month").trim().toLowerCase();
  const report = await hostedUsage({ api, publishableKey, externalUserId, window: windowName });
  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  const plan = typeof report.app.plan === "string" ? report.app.plan : JSON.stringify(report.app.plan);
  const lines: string[] = [
    `app        ${app ?? "(app)"} · plan ${plan} · window ${report.window}`,
  ];
  lines.push(
    `spend      ${usd(report.app.spend_micros)} this ${report.window} · ${String(report.app.runs_this_month)} run(s) this month`,
  );
  const storageLimit = report.app.storage_limit_bytes;
  lines.push(
    `storage    ${fmtBytes(report.app.storage_bytes)}${storageLimit > 0 ? ` / ${fmtBytes(storageLimit)}` : ""}`,
  );
  lines.push(
    `user       ${externalUserId} · ${usd(report.user.cost_micros)} this ${report.window} · protected users ${String(report.app.protected_users)}`,
  );
  for (const row of report.user.by_unit ?? []) {
    lines.push(
      `  by unit  ${row.kind.padEnd(10)} ${row.unit.padEnd(7)} qty ${String(row.quantity)} · ${String(row.events)} event(s) · ${usd(row.cost_micros)}`,
    );
  }
  if ((report.user.by_unit ?? []).length === 0) {
    for (const row of report.user.by_kind ?? []) {
      lines.push(
        `  by kind  ${row.kind.padEnd(10)} qty ${String(row.quantity)} · ${String(row.events)} event(s) · ${usd(row.cost_micros)}`,
      );
    }
  }
  const limits = Object.entries(report.app.limits ?? {})
    .filter(([, value]) => typeof value === "number" || typeof value === "string" || typeof value === "boolean")
    .map(([key, value]) => `${key}=${String(value)}`);
  if (limits.length > 0) lines.push(`limits     ${limits.join(" · ")}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** `runs tail <id>`: the control plane's paged event log, until the run is terminal. */
async function cmdRuns(args: Args): Promise<number> {
  const sub = args.positional[0];
  if (sub !== "tail") throw new Error("usage: leftspin runs tail <run-id> [--app <id>]");
  const runId = args.positional[1];
  if (runId === undefined) throw new Error("runs tail needs a run id");

  const hosted = await readHostedConfig(resolve(flag(args, "dir") ?? CONTEXT_DIR));
  const api = (flag(args, "api") ?? env("LEFTSPIN_API") ?? hosted?.api ?? "http://localhost:8080").replace(/\/+$/, "");
  const app = flag(args, "app") ?? env("LEFTSPIN_APP") ?? hosted?.app;
  const appKey = flag(args, "app-key") ?? env("LEFTSPIN_APP_KEY") ?? flag(args, "secret-key") ?? env("LEFTSPIN_SECRET_KEY");

  if (app === undefined) {
    throw new HarnessError("config_invalid", "runs tail needs --app <id> (or LEFTSPIN_APP, or a leftspin/hosted.json from `leftspin init --api`).");
  }
  if (appKey === undefined) {
    throw new HarnessError("config_invalid", "runs tail needs --app-key sk_… (or LEFTSPIN_APP_KEY). The publishable key cannot read the control plane.");
  }

  const result = await tailRun({
    api,
    app,
    runId,
    appKey,
    onEvent: (event) => {
      process.stdout.write(`${String(event.seq).padStart(3, " ")}  ${event.type}  ${JSON.stringify(event.data).slice(0, 160)}\n`);
    },
  });

  process.stdout.write(`\n${runId} → ${result.status} (${String(result.events)} event(s))\n`);
  return result.status === "completed" ? 0 : 1;
}
