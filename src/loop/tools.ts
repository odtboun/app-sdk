import { HarnessError } from "../errors.ts";
import type { AppContext, CachePlan, Tool, ToolCtx, ToolMode, ToolSchema } from "../types.ts";
import { hashValue } from "../util/canonical.ts";
import { assertSupportedSchema } from "./validate.ts";

/**
 * Tool binding and execution.
 *
 * The declaration in `tools/<name>.yaml` is what the model sees; the handler is
 * what runs. Both are needed and they must agree, so every disagreement is a
 * startup error rather than a runtime surprise: a model calling a tool whose
 * schema says one thing while the handler reads another is how an app ships a
 * button that silently does nothing.
 */

export interface ToolBinding {
  name: string;
  tool: Tool;
  decl: ToolSchema;
  mode: ToolMode;
}

export interface ToolRuntime {
  bindings: Map<string, ToolBinding>;
  /** Declarations sent on every request (O5). */
  inline: ToolSchema[];
  /** Declarations reachable through `load_tool` in this run. */
  catalogued: ToolSchema[];
  /**
   * Synthetic tool, present only when something is catalogued. Its declaration is
   * generated here, so unlike a user handler it always has a description and schema.
   */
  loader: (Tool & { description: string; schema: Record<string, unknown> }) | null;
  /** Every declaration by name, including catalogued ones. */
  decls: Map<string, ToolSchema>;
}

export const LOAD_TOOL = "load_tool";

/**
 * Exhaustive schema check at construction time, not per call: a keyword this
 * harness cannot enforce is a config error, and finding out at startup beats
 * finding out when a user taps a button.
 */
export function buildToolRuntime(ctx: AppContext, tools: Tool[], plan: CachePlan): ToolRuntime {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (byName.has(tool.name)) {
      throw new HarnessError("config_invalid", `two handlers registered for tool '${tool.name}'`);
    }
    byName.set(tool.name, tool);
  }

  const decls = new Map(ctx.toolDecls.map((d) => [d.name, d]));
  const strict = ctx.source === "directory";

  if (strict) {
    for (const name of decls.keys()) {
      if (!byName.has(name)) {
        throw new HarnessError(
          "config_invalid",
          `tools/${name}.yaml is declared but no handler is registered. Pass it in \`new Harness({ tools: [...] })\`.`,
          { tool: name },
        );
      }
    }
    for (const name of byName.keys()) {
      if (!decls.has(name)) {
        throw new HarnessError(
          "config_invalid",
          `handler '${name}' has no declaration. Add tools/${name}.yaml — the file is what the model sees.`,
          { tool: name },
        );
      }
    }
  }

  const bindings = new Map<string, ToolBinding>();
  for (const [name, tool] of byName) {
    // The declaration is the schema the model sees *and* the one arguments are
    // validated against (`binding.decl.schema`). So when a declaration exists, a
    // second copy on the handler is dead weight — it can only ever be wrong, never
    // used. The handler supplies behaviour (run/reconcile) and nothing else; a stale
    // copy is ignored rather than treated as a fatal disagreement.
    const declared = decls.get(name);
    if (declared === undefined && (tool.schema === undefined || tool.description === undefined)) {
      throw new HarnessError(
        "config_invalid",
        `handler '${name}' has no tools/${name}.yaml declaration, so it must carry its own \`description\` and \`schema\` — a tool the model can call needs a schema from somewhere.`,
        { tool: name },
      );
    }
    const decl = declared ?? {
      name,
      description: tool.description as string,
      schema: tool.schema as Record<string, unknown>,
    };
    // The file decides the mode when it declares one: the mode is what happens after a
    // crash, and the operator is the one who can answer that.
    const mode = ctx.toolModes[name] ?? tool.mode ?? "idempotent";

    if (mode === "reconcilable" && typeof tool.reconcile !== "function") {
      throw new HarnessError(
        "config_invalid",
        `tool '${name}' declares mode 'reconcilable' but has no reconcile(key). Either implement it or mark the tool 'unreconcilable'.`,
        { tool: name },
      );
    }

    assertSupportedSchema(decl.schema, `tools/${name}`);
    bindings.set(name, { name, tool, decl, mode });
  }

  const inline = [...bindings.values()]
    .filter((b) => plan.inlineTools.includes(b.name))
    .map((b) => b.decl);
  const catalogued = [...bindings.values()]
    .filter((b) => plan.cataloguedTools.includes(b.name))
    .map((b) => b.decl);

  return {
    bindings,
    inline,
    catalogued,
    loader: catalogued.length === 0 ? null : makeLoader(catalogued),
    decls: new Map([...bindings.values()].map((b) => [b.name, b.decl])),
  };
}

/**
 * O5: the deferred-loading tool. Its result is a schema, appended to the tail of
 * this run only — the app prefix never changes, so one app's cache stays hot for
 * every other user.
 */
function makeLoader(catalogued: ToolSchema[]): Tool & { description: string; schema: Record<string, unknown> } {
  const available = new Map(catalogued.map((d) => [d.name, d]));
  return {
    name: LOAD_TOOL,
    description: "Return the full schema of a tool listed in the tool catalogue.",
    mode: "idempotent",
    schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          enum: catalogued.map((d) => d.name),
          description: "Tool name from the catalogue.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async run(args) {
      const name = (args as { name?: unknown }).name;
      const decl = typeof name === "string" ? available.get(name) : undefined;
      if (decl === undefined) {
        throw new HarnessError("tool_args_invalid", `unknown tool '${String(name)}'`);
      }
      return decl;
    },
  };
}

/**
 * Idempotency key, derived from what the call *is*, not from what the provider
 * called it.
 *
 * The plan's `sha256(runId, step, callId)` is not good enough: a model re-issued
 * after a crash invents a new call id, the key changes, and the side effect the
 * key was supposed to dedupe fires a second time. Deriving from
 * (run, step, tool, args) survives a nondeterministic provider and a reordered
 * batch — the same logical call always yields the same key.
 */
export function idempotencyKey(runId: string, step: number, tool: string, args: unknown): string {
  return hashValue({ runId, step, tool, args });
}

const TIMEOUT = Symbol("tool-timeout");

export async function executeTool(
  binding: ToolBinding,
  args: unknown,
  ctx: ToolCtx,
  timeoutMs: number,
): Promise<{ ok: true; output: unknown } | { ok: false; error: HarnessError }> {
  const budget = binding.tool.timeoutMs ?? timeoutMs;
  let timer: NodeJS.Timeout | null = null;

  try {
    const result = await Promise.race([
      binding.tool.run(args, ctx),
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), budget);
      }),
      abortPromise(ctx.signal),
    ]);

    if (result === TIMEOUT) {
      return {
        ok: false,
        error: new HarnessError("tool_timeout", `tool '${binding.name}' exceeded ${String(budget)}ms`, {
          tool: binding.name,
          timeoutMs: budget,
        }),
      };
    }
    return { ok: true, output: result };
  } catch (e) {
    if (ctx.signal.aborted) {
      return { ok: false, error: new HarnessError("aborted", `tool '${binding.name}' aborted`) };
    }
    return {
      ok: false,
      error:
        e instanceof HarnessError
          ? e
          : new HarnessError("tool_failed", `tool '${binding.name}' failed: ${(e as Error).message}`, {
              tool: binding.name,
            }, { cause: e }),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function abortPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

/**
 * Bounded parallel map that preserves input order. Tool calls in one step are
 * independent by construction, but they share a rate limit and a wallet, so the
 * bound is not cosmetic.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}
