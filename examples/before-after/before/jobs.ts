/**
 * Job rows.
 *
 * The state has to outlive the process: the request that starts a 40-second
 * render and the request that collects it are separate invocations, and on a
 * serverless deployment they land on different machines with nothing shared but
 * the database. So nothing about a job is kept in memory here — every read goes
 * to SQLite.
 *
 * SQLite is the right size for this: one file, no server, and it survives a
 * redeploy as long as the file is on a volume that does.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export type JobStatus = "submitting" | "queued" | "running" | "completed" | "failed";

export interface Job {
  id: string;
  providerRequestId: string | null;
  /** Where to ask about the job, as the vendor returned it. */
  statusUrl: string | null;
  /** Where to fetch the finished artifact, as the vendor returned it. */
  responseUrl: string | null;
  status: JobStatus;
  progress: number;
  /** Our own URL once the bytes are stored; the vendor's URLs expire. */
  resultUrl: string | null;
  blobPath: string | null;
  bytes: number;
  /** Vendor status polls served for this job. */
  attempts: number;
  error: string | null;
  /** `webhook` or `poll` — which path actually finished the job. */
  finishedVia: string | null;
  createdAt: number;
  updatedAt: number;
}

export const defaultDbPath = join(dirname(fileURLToPath(import.meta.url)), "data", "jobs.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id                  TEXT PRIMARY KEY,
  provider_request_id TEXT,
  status_url          TEXT,
  response_url        TEXT,
  status              TEXT    NOT NULL,
  progress            REAL    NOT NULL DEFAULT 0,
  result_url          TEXT,
  blob_path           TEXT,
  bytes               INTEGER NOT NULL DEFAULT 0,
  attempts            INTEGER NOT NULL DEFAULT 0,
  error               TEXT,
  finished_via        TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_by_provider_request ON jobs (provider_request_id);
`;

interface Row {
  id: string;
  provider_request_id: string | null;
  status_url: string | null;
  response_url: string | null;
  status: string;
  progress: number;
  result_url: string | null;
  blob_path: string | null;
  bytes: number;
  attempts: number;
  error: string | null;
  finished_via: string | null;
  created_at: number;
  updated_at: number;
}

function toJob(row: Row): Job {
  return {
    id: row.id,
    providerRequestId: row.provider_request_id,
    statusUrl: row.status_url,
    responseUrl: row.response_url,
    status: row.status as JobStatus,
    progress: row.progress,
    resultUrl: row.result_url,
    blobPath: row.blob_path,
    bytes: row.bytes,
    attempts: row.attempts,
    error: row.error,
    finishedVia: row.finished_via,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class Jobs {
  readonly path: string;
  private readonly db: DatabaseSync;

  constructor(path: string = defaultDbPath) {
    mkdirSync(dirname(path), { recursive: true });
    this.path = path;
    this.db = new DatabaseSync(path);
    // Two writers at once is normal here: a poll and a webhook can arrive together.
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  /**
   * The row is written before the vendor is called, so a process that dies
   * mid-submit leaves something to look at instead of a silent hole.
   */
  create(id: string): Job {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO jobs (id, status, progress, bytes, attempts, created_at, updated_at) VALUES (?, 'submitting', 0, 0, 0, ?, ?)",
      )
      .run(id, now, now);
    const job = this.get(id);
    if (job === undefined) throw new Error(`job ${id} vanished after insert`);
    return job;
  }

  submitted(id: string, info: { requestId: string; statusUrl: string; responseUrl: string }): void {
    this.db
      .prepare(
        "UPDATE jobs SET status = 'queued', provider_request_id = ?, status_url = ?, response_url = ?, updated_at = ? WHERE id = ?",
      )
      .run(info.requestId, info.statusUrl, info.responseUrl, Date.now(), id);
  }

  recordPoll(id: string, state: { status: JobStatus; progress: number }): Job {
    this.db
      .prepare(
        "UPDATE jobs SET status = ?, progress = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'failed')",
      )
      .run(state.status, Math.min(1, Math.max(0, state.progress)), Date.now(), id);
    return this.get(id) ?? this.mustGet(id);
  }

  complete(id: string, info: { resultUrl: string; blobPath: string; bytes: number; via: string }): void {
    this.db
      .prepare(
        "UPDATE jobs SET status = 'completed', progress = 1, result_url = ?, blob_path = ?, bytes = ?, finished_via = ?, error = NULL, updated_at = ? WHERE id = ? AND status <> 'completed'",
      )
      .run(info.resultUrl, info.blobPath, info.bytes, info.via, Date.now(), id);
  }

  fail(id: string, message: string): void {
    this.db
      .prepare("UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'failed')")
      .run(message, Date.now(), id);
  }

  get(id: string): Job | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as unknown as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  findByProviderRequest(requestId: string): Job | undefined {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE provider_request_id = ?")
      .get(requestId) as unknown as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  close(): void {
    this.db.close();
  }

  private mustGet(id: string): Job {
    const job = this.get(id);
    if (job === undefined) throw new Error(`job ${id} disappeared`);
    return job;
  }
}
