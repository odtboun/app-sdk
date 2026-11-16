import { HarnessError } from "../errors.ts";
import { attachmentMeta, attachmentTitle } from "../media/attachments.ts";
import type { AppContext, CachePlan, CacheSegment, RunInput, ToolSchema } from "../types.ts";
import { canonicalJson, estimateTokens, hashValue, normalizeText, sha256Hex } from "../util/canonical.ts";

/**
 * The context packager.
 *
 * Two invariants, and they are the reason this file exists rather than a few
 * template strings at the call site:
 *
 * 1. **Byte-stability.** The app prefix is a pure function of the app context.
 *    No clock, no request id, no user id, no map order. Two requests from two
 *    different users on two different machines produce the same bytes, so the
 *    provider's cache hits across the whole user base instead of per session.
 *
 * 2. **One place that decides layout.** Assembling the prompt anywhere else is
 *    how a dynamic field ends up above a cached block and quietly costs 3×.
 *
 * Note on where tool schemas live: they are **not** pasted into the system text,
 * because every provider has a native field for them and duplicating them would
 * pay for the schemas twice. They are part of the cacheable prefix all the same,
 * so `appPrefix.hash` covers `{ system text, tool schemas }` — a schema edit has
 * to invalidate the cache, and it does.
 */

/** Above this many declared tools, only `hot: true` schemas are inlined (O5). */
export const HOT_TOOL_LIMIT = 8;

const SEPARATOR = "\n\n";

export interface PlanOptions {
  maxUserBlockChars: number;
  hotToolLimit?: number;
  /**
   * Per-attachment prose to place directly under that attachment's own tail
   * block. The harness fills this with a video description produced by
   * `mediaProvider.understandVideo` (docs/MEDIA.md §5, route two), so the note
   * sits with the clip it describes rather than in a second, disconnected list.
   * Tail only — the prefix is unaffected, which is the point.
   */
  attachmentNotes?: Readonly<Record<string, string>>;
}

export function buildCachePlan(ctx: AppContext, input: RunInput, opts: PlanOptions): CachePlan {
  const split = splitTools(ctx.toolDecls, opts.hotToolLimit ?? HOT_TOOL_LIMIT);
  const inlineSchemas = ctx.toolDecls
    .filter((d) => split.inline.includes(d.name))
    .map(schemaForModel)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const systemBytes = assemble([
    section("System", ctx.systemPrompt),
    split.catalogued.length === 0 ? null : section("Tool catalogue", catalogueLines(split.catalogued, ctx.toolDecls)),
    Object.keys(ctx.policy).length === 0 ? null : section("Policy", canonicalJson(ctx.policy)),
    ctx.examples === "" ? null : section("Examples", ctx.examples),
  ]);

  const userBlockBytes = buildUserBlock(input, opts.maxUserBlockChars);
  const tail = buildTail(ctx, input, opts.attachmentNotes ?? {});

  const segments: CacheSegment[] = [{ text: systemBytes, breakpoint: true }];
  if (userBlockBytes !== null) segments.push({ text: userBlockBytes, breakpoint: true });

  return {
    appPrefix: {
      bytes: systemBytes,
      // The cache key covers what is actually prefix-cached: system text plus the
      // tool definitions the provider serialises ahead of it.
      hash: sha256Hex(canonicalJson({ system: systemBytes, tools: inlineSchemas })),
      tokensEst: estimateTokens(systemBytes) + estimateTokens(canonicalJson(inlineSchemas)),
      tools: inlineSchemas,
    },
    userBlock: userBlockBytes === null ? null : { bytes: userBlockBytes, hash: sha256Hex(userBlockBytes) },
    tail,
    tailHash: sha256Hex(tail),
    segments,
    inlineTools: split.inline,
    cataloguedTools: split.catalogued,
  };
}

/**
 * The prefix is the cache key, so it must be the *only* thing that changes when
 * the app context changes — and nothing else may.
 */
export function assertPrefixStable(bytes: string): void {
  if (bytes.includes("\r")) {
    throw new HarnessError("config_invalid", "packaged prefix contains CR; normalisation is broken");
  }
  if (/[ \t]+\n/.test(bytes)) {
    throw new HarnessError("config_invalid", "packaged prefix contains trailing whitespace");
  }
  if (bytes.endsWith("\n")) {
    throw new HarnessError("config_invalid", "packaged prefix ends with a newline");
  }
}

function assemble(parts: Array<string | null>): string {
  const bytes = parts.filter((p): p is string => p !== null && p !== "").join(SEPARATOR);
  assertPrefixStable(bytes);
  return bytes;
}

function section(title: string, body: string): string {
  return `# ${title}${SEPARATOR}${body}`;
}

function schemaForModel(decl: ToolSchema): { name: string; description: string; schema: Record<string, unknown> } {
  return { name: decl.name, description: decl.description, schema: decl.schema };
}

/**
 * A one-line-per-tool catalogue. The model can see that a tool exists without
 * paying for its schema on every request; `load_tool` fetches the schema into
 * the tail for the rest of the run.
 */
function catalogueLines(names: string[], decls: ToolSchema[]): string {
  const byName = new Map(decls.map((d) => [d.name, d]));
  return names
    .map((name) => {
      const decl = byName.get(name);
      const description = decl === undefined ? "" : decl.description;
      return `- ${name}: ${description} (call load_tool to see its schema)`;
    })
    .join("\n");
}

function buildUserBlock(input: RunInput, maxChars: number): string | null {
  const user = input.user;
  if (user === undefined) return null;

  const parts: string[] = [];
  const profile = user.profile;
  if (profile !== undefined && Object.keys(profile).length > 0) {
    // The user *id* is deliberately absent: it is not information the model can
    // use, and it would put a stable identifier into every provider request.
    parts.push(section("User", canonicalJson(profile)));
  }
  if (user.memory !== undefined && user.memory.trim() !== "") {
    parts.push(section("Memory", clampMemory(normalizeText(user.memory), maxChars)));
  }
  if (parts.length === 0) return null;
  return parts.join(SEPARATOR);
}

const TRUNCATION_MARK = "\n[truncated]";

function clampMemory(memory: string, maxChars: number): string {
  if (memory.length <= maxChars) return memory;
  const cut = memory.slice(0, Math.max(0, maxChars - TRUNCATION_MARK.length));
  const boundary = cut.lastIndexOf("\n");
  const kept = boundary > maxChars * 0.5 ? cut.slice(0, boundary) : cut;
  return kept + TRUNCATION_MARK;
}

/**
 * The tail: everything that is allowed to vary per request. Playbooks first
 * (instructions), then the request, then artifacts, then attachments — so a long
 * attachment never pushes the instructions out of a truncation window.
 *
 * An attachment contributes exactly one block: its name and its metadata as
 * canonical JSON. Bytes never come near this function (docs/MEDIA.md §1), which
 * is why adding an image cannot change `appPrefix.hash`.
 *
 * A note for that attachment (today: a video description) is a second block
 * printed immediately after the attachment's own, so the clip and what was
 * understood about it stay adjacent — a caller reading the tail top to bottom
 * never has to match ids to find out which description belongs to which video.
 */
function buildTail(ctx: AppContext, input: RunInput, notes: Readonly<Record<string, string>>): string {
  const parts: string[] = [];

  for (const name of input.playbooks ?? []) {
    const body = ctx.playbooks.get(name);
    if (body === undefined) {
      const available = [...ctx.playbooks.keys()].sort();
      throw new HarnessError(
        "config_invalid",
        `unknown playbook '${name}'. Available: ${available.length === 0 ? "(none — add prompts/${name}.md)" : available.join(", ")}`,
        { playbook: name, available },
      );
    }
    parts.push(section(`Playbook: ${name}`, body));
  }

  const request = typeof input.input === "string" ? normalizeText(input.input) : canonicalJson(input.input);
  parts.push(section("Request", request));

  if (input.contract !== undefined) {
    // Tail, not prefix: a contract can vary per request, and one that varies in the
    // cached block would make every user's prefix unique. The loop validates against
    // this same schema, so the statement and the check cannot drift.
    parts.push(
      section(
        `Contract: ${input.contract.name ?? "output"}`,
        `Return one JSON object matching this JSON Schema. No prose, no code fence.\n\n${canonicalJson(input.contract.schema)}`,
      ),
    );
  }

  for (const artifact of input.artifacts ?? []) {
    parts.push(section(`Artifact: ${artifact.name}`, normalizeText(artifact.text)));
  }

  for (const attachment of input.attachments ?? []) {
    parts.push(section(`Attachment: ${attachmentTitle(attachment)}`, canonicalJson(attachmentMeta(attachment))));
    // `Object.hasOwn`, not a truthiness check on `notes[id]`: a key that happens
    // to be "constructor" must not read through the prototype chain.
    const note = Object.hasOwn(notes, attachment.id) ? notes[attachment.id] : undefined;
    if (note !== undefined && note !== "") {
      parts.push(section(`Video: ${attachmentTitle(attachment)}`, note));
    }
  }

  const tail = parts.join(SEPARATOR);
  if (tail.includes("\r")) {
    throw new HarnessError("config_invalid", "packaged tail contains CR; normalisation is broken");
  }
  return tail;
}

/**
 * O5: mark tools hot in `tools/*.yaml`. Small apps do not pay for the mechanism
 * at all — under the limit every schema is inline and there is no catalogue and
 * no `load_tool` step.
 */
function splitTools(decls: ToolSchema[], limit: number): { inline: string[]; catalogued: string[] } {
  if (decls.length <= limit) {
    return { inline: decls.map((d) => d.name), catalogued: [] };
  }
  const hot = decls.filter((d) => d.hot === true);
  if (hot.length === 0) {
    throw new HarnessError(
      "config_invalid",
      `${decls.length} tools declared but none is marked \`hot: true\`. Inline the ones the model uses most (up to ${limit}) in tools/*.yaml; the rest become catalogue-only and load on demand.`,
      { tools: decls.length, limit },
    );
  }
  if (hot.length > limit) {
    throw new HarnessError(
      "config_invalid",
      `${hot.length} tools are marked \`hot: true\` but at most ${limit} may be inline. Move the rest to catalogue-only.`,
      { hot: hot.length, limit },
    );
  }
  const hotNames = new Set(hot.map((d) => d.name));
  return {
    inline: decls.filter((d) => hotNames.has(d.name)).map((d) => d.name),
    catalogued: decls.filter((d) => !hotNames.has(d.name)).map((d) => d.name),
  };
}

/** O11: what the journal records so a cost change has a cause. */
export function wireRecord(plan: CachePlan, ctx: AppContext): Record<string, unknown> {
  return {
    appPrefixHash: plan.appPrefix.hash,
    userBlockHash: plan.userBlock?.hash ?? null,
    tailHash: plan.tailHash,
    prefixTokensEst: plan.appPrefix.tokensEst,
    configHash: ctx.configHash,
    inlineTools: plan.inlineTools,
  };
}

/** Convenience for tests and `app-harness describe`. */
export function prefixFingerprint(ctx: AppContext, opts: PlanOptions): string {
  return buildCachePlan(ctx, { input: "" }, opts).appPrefix.hash;
}

export { hashValue };
