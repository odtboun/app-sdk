import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { HarnessError } from "../errors.ts";
import type {
  Event,
  RunInit,
  RunRecord,
  RunStatus,
  StepRecord,
  Store,
  ToolIntent,
  ToolResultRecord,
} from "../types.ts";

/**
 * The durable journal: one SQLite file, WAL, one writer.
 *
 * DDIA-shaped on purpose. The journal is an append-only log of what the run
 * decided and what it did, and every write that matters is a single transaction:
 *
 *   intent  → committed BEFORE the side effect runs
 *   result  → committed after it
 *   step    → committed at the step boundary, carrying usage and cost
 *
 * That ordering is what makes "did this already happen?" answerable after a
 * crash, and it is why `getRun` can rebuild a run without any in-process state.
 *
 * Durability is `synchronous=NORMAL`: a process crash loses nothing, a power cut
 * can lose the last transaction. Say that plainly rather than implying fsync per
 * step; if you need the stronger guarantee, that is one pragma away and it costs
 * a write per step.
 */

const SCHEMA_VERSION = 2;

/**
 * Forward-only migrations, keyed by the version they produce. A journal is somebody's
 * production record; it is upgraded in place and never rewritten, and an older binary
 * refuses to open a newer journal rather than reading half of it.
 *
 * Adding this (schema 2 = the step's provider receipt, reasoning tokens and tool calls)
 * is also what makes `npm i app-package@latest` safe for a journal on disk.
 */
const MIGRATIONS: Record<number, string[]> = {
  2: [
    "alter table steps add column provider_cost_micro_usd integer",
    "alter table steps add column reasoning_tokens integer",
    "alter table steps add column tool_calls text",
    "alter table runs add column harness_version text",
  ],
};

const SCHEMA = `
create table if not exists runs (
  run_id            text primary key,
  app_id            text not null,
  user_id           text,
  shape             text not null,
  trigger           text not null,
  input_hash        text not null,
  app_prefix_hash   text not null,
  user_block_hash   text,
  prefix_tokens_est integer not null,
  model             text not null,
  started_at        integer not null,
  parent_run_id     text,
  config_hash       text,
  status            text,
  reason            text,
  output            text,
  ended_at          integer,
  wire_bytes        text,
  harness_version   text
);

create table if not exists events (
  run_id  text not null,
  seq     integer not null,
  type    text not null,
  body    text not null,
  at      integer not null,
  primary key (run_id, seq)
);

create table if not exists tool_intents (
  run_id          text not null,
  step            integer not null,
  call_id         text not null,
  tool            text not null,
  args            text not null,
  args_hash       text not null,
  idempotency_key text not null,
  created_at      integer not null,
  primary key (run_id, idempotency_key)
);

create table if not exists tool_results (
  run_id          text not null,
  step            integer not null,
  call_id         text not null,
  tool            text not null,
  ok              integer not null,
  output          text,
  error           text,
  idempotency_key text not null,
  duration_ms     integer not null,
  created_at      integer not null,
  reconciled      integer not null default 0,
  primary key (run_id, idempotency_key)
);

create table if not exists steps (
  run_id             text not null,
  step               integer not null,
  model              text not null,
  tokens_in          integer not null,
  tokens_out         integer not null,
  cache_read_tokens  integer not null,
  cache_write_tokens integer not null,
  cost_micro_usd     integer not null,
  ttft_ms            integer,
  duration_ms        integer not null,
  finish_reason      text,
  text               text,
  text_hash          text,
  provider_cost_micro_usd integer,
  reasoning_tokens   integer,
  tool_calls         text,
  primary key (run_id, step)
);

create index if not exists runs_started_at on runs (started_at desc);
`;

export interface SqliteStoreOptions {
  /** File path, or ":memory:". Parent directories are created. */
  path: string;
  /** `NORMAL` (default) survives a process crash; `FULL` also a power cut. */
  synchronous?: "NORMAL" | "FULL";
}

type Row = Record<string, unknown>;

export function sqliteStore(options: SqliteStoreOptions): Store & { db: DatabaseSync } {
  const path = options.path;
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch (e) {
    throw new HarnessError(
      "store_error",
      `cannot open journal at ${path}: ${(e as Error).message}. Node 22.6+ is required for node:sqlite.`,
      { path },
      { cause: e },
    );
  }

  db.exec("pragma journal_mode = wal");
  db.exec(`pragma synchronous = ${options.synchronous ?? "NORMAL"}`);
  db.exec("pragma busy_timeout = 5000");
  db.exec("pragma foreign_keys = on");

  const stored = (db.prepare("pragma user_version").get() as Row | undefined)?.["user_version"];
  const version = typeof stored === "number" ? stored : 0;
  if (version > SCHEMA_VERSION) {
    throw new HarnessError(
      "store_error",
      `journal at ${path} was written by a newer version of this package (journal schema ${String(version)} > ${String(SCHEMA_VERSION)}). Upgrade the package, or point at a different journal; downgrading the package does not downgrade the file.`,
      { path, version, supported: SCHEMA_VERSION },
    );
  }
  if (version > 0 && version < SCHEMA_VERSION) {
    // In place, one transaction per step, in order. `create table if not exists` above
    // means a v0 file (a fresh database) never reaches this branch.
    for (let next = version + 1; next <= SCHEMA_VERSION; next += 1) {
      const statements = MIGRATIONS[next];
      if (statements === undefined) {
        throw new HarnessError("store_error", `no migration from journal schema ${String(next - 1)} to ${String(next)}`, { path });
      }
      db.exec("begin immediate");
      try {
        for (const statement of statements) db.exec(statement);
        db.exec(`pragma user_version = ${String(next)}`);
        db.exec("commit");
      } catch (e) {
        try {
          db.exec("rollback");
        } catch {
          // already rolled back
        }
        throw new HarnessError(
          "store_error",
          `cannot upgrade the journal at ${path} from schema ${String(next - 1)} to ${String(next)}: ${(e as Error).message}`,
          { path, from: next - 1, to: next },
          { cause: e },
        );
      }
    }
  }
  db.exec(SCHEMA);
  db.exec(`pragma user_version = ${String(SCHEMA_VERSION)}`);

  const tx = <T>(fn: () => T): T => {
    db.exec("begin immediate");
    try {
      const out = fn();
      db.exec("commit");
      return out;
    } catch (e) {
      try {
        db.exec("rollback");
      } catch {
        // The transaction is already gone; the original error is the useful one.
      }
      throw e;
    }
  };

  const insertEvent = db.prepare(
    "insert or replace into events (run_id, seq, type, body, at) values (?,?,?,?,?)",
  );
  const maxSeq = db.prepare("select coalesce(max(seq), 0) as seq from events where run_id = ?");

  return {
    db,

    async createRun(init: RunInit) {
      db.prepare(
        `insert into runs (run_id, app_id, user_id, shape, trigger, input_hash, app_prefix_hash,
                           user_block_hash, prefix_tokens_est, model, started_at, parent_run_id, config_hash,
                           harness_version)
         values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         on conflict (run_id) do nothing`,
      ).run(
        init.runId,
        init.appId,
        init.userId ?? null,
        init.shape,
        init.trigger,
        init.inputHash,
        init.appPrefixHash,
        init.userBlockHash,
        init.prefixTokensEst,
        init.model,
        init.startedAt,
        init.parentRunId ?? null,
        init.configHash ?? null,
        init.harnessVersion ?? null,
      );
    },

    async appendEvents(runId: string, events: Event[], now: number) {
      tx(() => {
        const start = Number((maxSeq.get(runId) as Row)["seq"] ?? 0);
        events.forEach((event, offset) => {
          insertEvent.run(runId, start + offset + 1, event.t, JSON.stringify(event), now);
        });
      });
    },

    async putIntent(intent: ToolIntent) {
      db.prepare(
        `insert into tool_intents (run_id, step, call_id, tool, args, args_hash, idempotency_key, created_at)
         values (?,?,?,?,?,?,?,?)
         on conflict (run_id, idempotency_key) do nothing`,
      ).run(
        intent.runId,
        intent.step,
        intent.callId,
        intent.tool,
        JSON.stringify(intent.args ?? null),
        intent.argsHash,
        intent.idempotencyKey,
        intent.createdAt,
      );
    },

    async putResult(result: ToolResultRecord) {
      db.prepare(
        `insert into tool_results (run_id, step, call_id, tool, ok, output, error, idempotency_key,
                                   duration_ms, created_at, reconciled)
         values (?,?,?,?,?,?,?,?,?,?,?)
         on conflict (run_id, idempotency_key) do update set
           ok = excluded.ok, output = excluded.output, error = excluded.error,
           duration_ms = excluded.duration_ms, reconciled = excluded.reconciled`,
      ).run(
        result.runId,
        result.step,
        result.callId,
        result.tool,
        result.ok ? 1 : 0,
        result.output === undefined ? null : JSON.stringify(result.output),
        result.error ?? null,
        result.idempotencyKey,
        Math.round(result.durationMs),
        result.createdAt,
        result.reconciled === true ? 1 : 0,
      );
    },

    async putStep(step: StepRecord) {
      db.prepare(
        `insert into steps (run_id, step, model, tokens_in, tokens_out, cache_read_tokens,
                            cache_write_tokens, cost_micro_usd, ttft_ms, duration_ms, finish_reason,
                            text, text_hash, provider_cost_micro_usd, reasoning_tokens, tool_calls)
         values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         on conflict (run_id, step) do update set
           model = excluded.model, tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out,
           cache_read_tokens = excluded.cache_read_tokens,
           cache_write_tokens = excluded.cache_write_tokens,
           cost_micro_usd = excluded.cost_micro_usd, ttft_ms = excluded.ttft_ms,
           duration_ms = excluded.duration_ms, finish_reason = excluded.finish_reason,
           text = excluded.text, text_hash = excluded.text_hash,
           provider_cost_micro_usd = excluded.provider_cost_micro_usd,
           reasoning_tokens = excluded.reasoning_tokens,
           tool_calls = excluded.tool_calls`,
      ).run(
        step.runId,
        step.step,
        step.model,
        step.tokensIn,
        step.tokensOut,
        step.cacheReadTokens,
        step.cacheWriteTokens,
        step.costMicroUsd,
        step.ttftMs,
        Math.round(step.durationMs),
        step.finishReason,
        step.text ?? null,
        step.textHash ?? null,
        step.providerCostMicroUsd ?? null,
        step.reasoningTokens ?? null,
        step.toolCalls === undefined ? null : JSON.stringify(step.toolCalls),
      );
    },

    async getRun(runId: string, opts?: { events?: boolean }) {
      const run = db.prepare("select * from runs where run_id = ?").get(runId) as Row | undefined;
      if (run === undefined) return null;

      const steps = db
        .prepare("select * from steps where run_id = ? order by step asc")
        .all(runId) as Row[];
      const intents = db
        .prepare("select * from tool_intents where run_id = ? order by step asc, created_at asc")
        .all(runId) as Row[];
      const results = db
        .prepare("select * from tool_results where run_id = ? order by step asc, created_at asc")
        .all(runId) as Row[];

      const record: RunRecord = {
        init: {
          runId,
          appId: String(run["app_id"]),
          ...(run["user_id"] === null ? {} : { userId: String(run["user_id"]) }),
          shape: String(run["shape"]) as RunInit["shape"],
          trigger: String(run["trigger"]) as RunInit["trigger"],
          inputHash: String(run["input_hash"]),
          appPrefixHash: String(run["app_prefix_hash"]),
          userBlockHash: run["user_block_hash"] === null ? null : String(run["user_block_hash"]),
          prefixTokensEst: Number(run["prefix_tokens_est"]),
          model: String(run["model"]),
          startedAt: Number(run["started_at"]),
          ...(run["parent_run_id"] === null ? {} : { parentRunId: String(run["parent_run_id"]) }),
          ...(run["harness_version"] === null || run["harness_version"] === undefined
            ? {}
            : { harnessVersion: String(run["harness_version"]) }),
          ...(run["config_hash"] === null ? {} : { configHash: String(run["config_hash"]) }),
        },
        status: run["status"] === null ? null : (String(run["status"]) as RunStatus),
        steps: steps.map(toStep),
        intents: intents.map(toIntent),
        results: results.map(toResult),
        ...(run["reason"] === null ? {} : { reason: String(run["reason"]) }),
        ...(run["output"] === null ? {} : { output: parseJson(run["output"]) }),
        ...(run["ended_at"] === null ? {} : { endedAt: Number(run["ended_at"]) }),
        ...(run["wire_bytes"] === null ? {} : { wireBytes: String(run["wire_bytes"]) }),
      };

      if (opts?.events === true) {
        record.events = (db.prepare("select body from events where run_id = ? order by seq asc").all(runId) as Row[]).map(
          (row) => parseJson(row["body"]) as Event,
        );
      }
      return record;
    },

    async listRuns(opts?: { limit?: number }) {
      const rows = db
        .prepare("select * from runs order by started_at desc limit ?")
        .all(opts?.limit ?? 50) as Row[];
      return rows.map((run) => ({
        runId: String(run["run_id"]),
        appId: String(run["app_id"]),
        ...(run["user_id"] === null ? {} : { userId: String(run["user_id"]) }),
        shape: String(run["shape"]) as RunInit["shape"],
        trigger: String(run["trigger"]) as RunInit["trigger"],
        inputHash: String(run["input_hash"]),
        appPrefixHash: String(run["app_prefix_hash"]),
        userBlockHash: run["user_block_hash"] === null ? null : String(run["user_block_hash"]),
        prefixTokensEst: Number(run["prefix_tokens_est"]),
        model: String(run["model"]),
        startedAt: Number(run["started_at"]),
      }));
    },

    async finishRun(runId, patch) {
      const updated = db
        .prepare(
          `update runs set status = ?, reason = ?, output = ?, ended_at = ?, wire_bytes = ?
           where run_id = ?`,
        )
        .run(
          patch.status,
          patch.reason ?? null,
          patch.output === undefined ? null : JSON.stringify(patch.output),
          patch.endedAt,
          patch.wireBytes ?? null,
          runId,
        );
      if (Number(updated.changes) === 0) {
        throw new HarnessError("store_error", `finishRun: unknown run '${runId}'`, { runId });
      }
    },

    close() {
      db.close();
    },
  };
}

function toStep(row: Row): StepRecord {
  return {
    runId: String(row["run_id"]),
    step: Number(row["step"]),
    model: String(row["model"]),
    tokensIn: Number(row["tokens_in"]),
    tokensOut: Number(row["tokens_out"]),
    cacheReadTokens: Number(row["cache_read_tokens"]),
    cacheWriteTokens: Number(row["cache_write_tokens"]),
    costMicroUsd: Number(row["cost_micro_usd"]),
    ttftMs: row["ttft_ms"] === null ? null : Number(row["ttft_ms"]),
    durationMs: Number(row["duration_ms"]),
    finishReason: row["finish_reason"] === null ? null : String(row["finish_reason"]),
    ...(row["text"] === null ? {} : { text: String(row["text"]) }),
    ...(row["text_hash"] === null ? {} : { textHash: String(row["text_hash"]) }),
    ...(row["provider_cost_micro_usd"] === null || row["provider_cost_micro_usd"] === undefined
      ? {}
      : { providerCostMicroUsd: Number(row["provider_cost_micro_usd"]) }),
    ...(row["reasoning_tokens"] === null || row["reasoning_tokens"] === undefined
      ? {}
      : { reasoningTokens: Number(row["reasoning_tokens"]) }),
    ...(row["tool_calls"] === null || row["tool_calls"] === undefined
      ? {}
      : { toolCalls: parseJson(row["tool_calls"]) as NonNullable<StepRecord["toolCalls"]> }),
  };
}

function toIntent(row: Row): ToolIntent {
  return {
    runId: String(row["run_id"]),
    step: Number(row["step"]),
    callId: String(row["call_id"]),
    tool: String(row["tool"]),
    args: parseJson(row["args"]),
    argsHash: String(row["args_hash"]),
    idempotencyKey: String(row["idempotency_key"]),
    createdAt: Number(row["created_at"]),
  };
}

function toResult(row: Row): ToolResultRecord {
  return {
    runId: String(row["run_id"]),
    step: Number(row["step"]),
    callId: String(row["call_id"]),
    tool: String(row["tool"]),
    ok: Number(row["ok"]) === 1,
    ...(row["output"] === null ? {} : { output: parseJson(row["output"]) }),
    ...(row["error"] === null ? {} : { error: String(row["error"]) }),
    idempotencyKey: String(row["idempotency_key"]),
    durationMs: Number(row["duration_ms"]),
    createdAt: Number(row["created_at"]),
    ...(Number(row["reconciled"]) === 1 ? { reconciled: true } : {}),
  };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}
