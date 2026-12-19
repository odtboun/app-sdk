import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { HarnessError } from "../errors.ts";
import type { AppContext, ToolMode, ToolSchema } from "../types.ts";
import { canonicalJson, normalizeText, sha256Hex } from "../util/canonical.ts";
import { parseYaml, splitFrontmatter } from "./yaml.ts";

/**
 * The app context is a directory, not database rows, so an app's prompts,
 * tool declarations and evals live in its own repo and are reviewed like code:
 *
 *   leftspin/
 *     app.md            # frontmatter = config, body = system prompt
 *     tools/<name>.yaml # schema + reconciliation mode (handler is code)
 *     prompts/<name>.md # playbooks, loaded to the tail on demand (O7)
 *     evals/<name>.jsonl
 */

export const CONTEXT_DIR = "leftspin";
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TOOL_EXT = new Set([".yaml", ".yml", ".json"]);

export async function loadAppContext(dir = join(process.cwd(), CONTEXT_DIR)): Promise<AppContext> {
  const files = new Map<string, string>();

  const appMd = await readContextFile(join(dir, "app.md"), "app.md", files, { required: true });
  const { data, body } = splitFrontmatter(appMd, "app.md");

  const { decls: toolDecls, modes: toolModes } = await loadToolDecls(dir, files);
  const playbooks = await loadPlaybooks(dir, files);
  const evals = await loadEvals(dir, files);

  const systemPrompt = normalizeText(body);
  if (systemPrompt === "") {
    throw new HarnessError("app_context_invalid", `${dir}/app.md has no prompt body (frontmatter alone is not a prompt)`);
  }

  const model = asStringMap(data["model"], "app.md: model");
  const policy = asRecord(data["policy"] ?? {}, "app.md: policy");
  const examplesRaw = data["examples"];
  const examples = typeof examplesRaw === "string" ? normalizeText(examplesRaw) : "";

  return {
    dir,
    source: "directory",
    systemPrompt,
    toolDecls,
    toolModes,
    policy,
    examples,
    model: { default: model["default"], scout: model["scout"] },
    playbooks,
    evals,
    configHash: configHashOf(files),
  };
}

/**
 * The programmatic form, for tests and for an app that generates its context.
 * Same rules: the hash is a function of the content only.
 */
export function defineAppContext(input: {
  systemPrompt: string;
  policy?: Record<string, unknown>;
  examples?: string;
  tools?: ToolSchema[];
  model?: { default?: string; scout?: string };
  playbooks?: Record<string, string>;
  dir?: string;
}): AppContext {
  const systemPrompt = normalizeText(input.systemPrompt);
  if (systemPrompt === "") {
    throw new HarnessError("app_context_invalid", "defineAppContext: systemPrompt is empty");
  }
  const toolDecls = (input.tools ?? []).map((t) => validateToolDecl(t, `<tool:${t.name}>`));
  const names = new Set<string>();
  for (const decl of toolDecls) {
    if (names.has(decl.name)) {
      throw new HarnessError("app_context_invalid", `defineAppContext: duplicate tool '${decl.name}'`);
    }
    names.add(decl.name);
  }
  const payload = {
    systemPrompt,
    policy: input.policy ?? {},
    examples: input.examples === undefined ? "" : normalizeText(input.examples),
    tools: toolDecls,
    model: input.model ?? {},
    playbooks: Object.entries(input.playbooks ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
  return {
    dir: input.dir ?? "<programmatic>",
    source: "programmatic",
    systemPrompt,
    toolDecls,
    toolModes: {},
    policy: input.policy ?? {},
    examples: input.examples === undefined ? "" : normalizeText(input.examples),
    model: input.model ?? {},
    playbooks: new Map(Object.entries(input.playbooks ?? {})),
    evals: [],
    configHash: sha256Hex(canonicalJson(payload)),
  };
}

async function readContextFile(
  path: string,
  rel: string,
  files: Map<string, string>,
  opts: { required?: boolean } = {},
): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    files.set(rel, text);
    return text;
  } catch (e) {
    if (opts.required === true) {
      throw new HarnessError(
        "app_context_invalid",
        `cannot read ${path}: ${(e as Error).message}. Run \`leftspin init\` to scaffold it.`,
        { path },
        { cause: e },
      );
    }
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new HarnessError("app_context_invalid", `cannot read ${path}: ${(e as Error).message}`, { path }, { cause: e });
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new HarnessError("app_context_invalid", `cannot list ${dir}: ${(e as Error).message}`, { dir }, { cause: e });
  }
}

async function loadToolDecls(
  dir: string,
  files: Map<string, string>,
): Promise<{ decls: ToolSchema[]; modes: Record<string, ToolMode> }> {
  const toolsDir = join(dir, "tools");
  const names = await listDir(toolsDir);
  const decls: ToolSchema[] = [];
  const modes: Record<string, ToolMode> = {};
  const seen = new Set<string>();

  for (const name of names) {
    const dot = name.lastIndexOf(".");
    const ext = dot < 0 ? "" : name.slice(dot);
    if (!TOOL_EXT.has(ext)) continue;
    const stem = name.slice(0, dot);
    const rel = `tools/${name}`;
    const source = await readContextFile(join(toolsDir, name), rel, files);
    let raw: Record<string, unknown>;
    if (ext === ".json") {
      try {
        raw = JSON.parse(source) as Record<string, unknown>;
      } catch (e) {
        throw new HarnessError("app_context_invalid", `${rel}: invalid JSON — ${(e as Error).message}`, { file: rel });
      }
    } else {
      raw = parseYaml(source, rel);
    }

    const declaredName = raw["name"];
    if (declaredName !== undefined && declaredName !== stem) {
      throw new HarnessError(
        "app_context_invalid",
        `${rel}: declares name '${String(declaredName)}' but the file is '${stem}${ext}'. The filename is the tool name; delete the field or rename the file.`,
        { file: rel },
      );
    }

    const mode = raw["mode"];
    const decl = validateToolDecl(
      {
        name: stem,
        description: raw["description"],
        schema: raw["schema"] ?? inferSchema(raw, rel),
        hot: raw["hot"],
        mode,
        executor: raw["executor"],
        endpoint: raw["endpoint"],
        secret: raw["secret"],
        timeout_ms: raw["timeout_ms"],
        max_result_bytes: raw["max_result_bytes"],
        approval: raw["approval"],
        cost_micros: raw["cost_micros"],
      },
      rel,
    );
    if (seen.has(decl.name)) {
      throw new HarnessError("app_context_invalid", `${rel}: duplicate tool '${decl.name}'`, { file: rel });
    }
    seen.add(decl.name);

    if (mode !== undefined) modes[decl.name] = mode as ToolMode;

    decls.push(decl);
  }

  return { decls: decls.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), modes };
}

/** A file that is itself a JSON Schema (`type: object` at the root) is accepted. */
function inferSchema(raw: Record<string, unknown>, rel: string): Record<string, unknown> {
  if (typeof raw["type"] === "string") {
    // Declaration metadata is not part of the schema. Anything left here would
    // change the prompt prefix whenever an endpoint or timeout is edited.
    const {
      name: _n,
      description: _d,
      hot: _h,
      mode: _m,
      executor: _e,
      endpoint: _p,
      secret: _s,
      timeout_ms: _t,
      max_result_bytes: _b,
      approval: _a,
      cost_micros: _c,
      ...rest
    } = raw;
    return rest;
  }
  throw new HarnessError(
    "app_context_invalid",
    `${rel}: missing 'schema'. Add a JSON Schema under a 'schema:' key, or make the file itself a schema (a root 'type:').`,
    { file: rel },
  );
}

const EXECUTORS: readonly ("http" | "client")[] = ["http", "client"];

function validateToolDecl(
  input: {
    name: unknown;
    description: unknown;
    schema: unknown;
    hot?: unknown;
    mode?: unknown;
    executor?: unknown;
    endpoint?: unknown;
    secret?: unknown;
    timeout_ms?: unknown;
    max_result_bytes?: unknown;
    approval?: unknown;
    cost_micros?: unknown;
  },
  rel: string,
): ToolSchema {
  const name = input.name;
  if (typeof name !== "string" || !TOOL_NAME.test(name)) {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: tool name '${String(name)}' must match ${String(TOOL_NAME)} (lowercase, digits, underscore)`,
      { file: rel },
    );
  }
  const description = input.description;
  if (typeof description !== "string" || description.trim() === "") {
    throw new HarnessError("app_context_invalid", `${rel}: missing 'description'. The model picks tools by description.`, {
      file: rel,
    });
  }
  const schema = input.schema;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new HarnessError("app_context_invalid", `${rel}: 'schema' must be a JSON Schema object`, { file: rel });
  }
  const hot = input.hot;
  if (hot !== undefined && typeof hot !== "boolean") {
    throw new HarnessError("app_context_invalid", `${rel}: 'hot' must be true or false`, { file: rel });
  }
  if (input.mode !== undefined) {
    if (typeof input.mode !== "string" || !TOOL_MODES.includes(input.mode as ToolMode)) {
      throw new HarnessError(
        "app_context_invalid",
        `${rel}: 'mode' must be one of ${TOOL_MODES.join(", ")} (got '${String(input.mode)}')`,
        { file: rel },
      );
    }
  }
  const executor = input.executor;
  if (executor !== undefined) {
    if (typeof executor !== "string" || !EXECUTORS.includes(executor as "http" | "client")) {
      throw new HarnessError(
        "app_context_invalid",
        `${rel}: 'executor' must be one of ${EXECUTORS.join(", ")} (got '${String(executor)}')`,
        { file: rel },
      );
    }
  }
  const endpoint = input.endpoint;
  if (endpoint !== undefined) {
    if (typeof endpoint !== "string" || endpoint.trim() === "") {
      throw new HarnessError("app_context_invalid", `${rel}: 'endpoint' must be a non-empty URL string`, { file: rel });
    }
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new HarnessError("app_context_invalid", `${rel}: 'endpoint' is not a valid URL (got '${endpoint}')`, {
        file: rel,
      });
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new HarnessError(
        "app_context_invalid",
        `${rel}: 'endpoint' must be http or https (got '${url.protocol}')`,
        { file: rel },
      );
    }
  }
  const secret = input.secret;
  if (secret !== undefined && (typeof secret !== "string" || secret.trim() === "")) {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: 'secret' must name an app secret (a non-empty string), never the secret value`,
      { file: rel },
    );
  }
  const timeoutMs = input.timeout_ms;
  if (timeoutMs !== undefined && (!isPositiveInteger(timeoutMs) || timeoutMs > 86_400_000)) {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: 'timeout_ms' must be a positive integer (milliseconds, at most 86400000)`,
      { file: rel },
    );
  }
  const maxResultBytes = input.max_result_bytes;
  if (maxResultBytes !== undefined && !isPositiveInteger(maxResultBytes)) {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: 'max_result_bytes' must be a positive integer`,
      { file: rel },
    );
  }
  const approval = input.approval;
  if (approval !== undefined && typeof approval !== "boolean" && approval !== "always") {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: 'approval' must be true, false or "always" (got '${String(approval)}')`,
      { file: rel },
    );
  }
  const costMicros = input.cost_micros;
  if (costMicros !== undefined && (!Number.isInteger(costMicros) || (costMicros as number) < 0)) {
    throw new HarnessError(
      "app_context_invalid",
      `${rel}: 'cost_micros' must be a non-negative integer (micro-dollars)`,
      { file: rel },
    );
  }
  return {
    name,
    description: description.trim(),
    schema: schema as Record<string, unknown>,
    ...(hot === undefined ? {} : { hot }),
    ...(executor === undefined ? {} : { executor: executor as "http" | "client" }),
    ...(endpoint === undefined ? {} : { endpoint: (endpoint as string).trim() }),
    ...(secret === undefined ? {} : { secret: (secret as string).trim() }),
    ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs as number }),
    ...(maxResultBytes === undefined ? {} : { max_result_bytes: maxResultBytes as number }),
    ...(approval === undefined ? {} : { approval: approval as boolean | "always" }),
    ...(costMicros === undefined ? {} : { cost_micros: costMicros as number }),
  };
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

async function loadPlaybooks(dir: string, files: Map<string, string>): Promise<Map<string, string>> {
  const promptsDir = join(dir, "prompts");
  const out = new Map<string, string>();
  for (const name of await listDir(promptsDir)) {
    if (!name.endsWith(".md")) continue;
    const rel = `prompts/${name}`;
    const body = normalizeText(await readContextFile(join(promptsDir, name), rel, files));
    if (body === "") {
      throw new HarnessError("app_context_invalid", `${rel}: playbook is empty`, { file: rel });
    }
    out.set(name.slice(0, -3), body);
  }
  return out;
}

async function loadEvals(dir: string, files: Map<string, string>): Promise<string[]> {
  const evalsDir = join(dir, "evals");
  const out: string[] = [];
  for (const name of await listDir(evalsDir)) {
    if (!name.endsWith(".jsonl")) continue;
    await readContextFile(join(evalsDir, name), `evals/${name}`, files);
    out.push(name.slice(0, -6));
  }
  return out;
}

function configHashOf(files: Map<string, string>): string {
  const entries = [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, text]) => [path, sha256Hex(text)]);
  return sha256Hex(canonicalJson(entries));
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessError("app_context_invalid", `${where} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function asStringMap(value: unknown, where: string): Record<string, string> {
  const record = asRecord(value, where);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v === null || v === undefined) continue;
    if (typeof v !== "string") throw new HarnessError("app_context_invalid", `${where}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

/** Modes the YAML may declare, exported so the harness can cross-check the handler. */
export const TOOL_MODES: readonly ToolMode[] = ["idempotent", "reconcilable", "unreconcilable"] as const;
