import type {
  Event,
  RunInit,
  RunRecord,
  StepRecord,
  Store,
  ToolIntent,
  ToolResultRecord,
} from "../types.ts";

/**
 * In-memory journal. The default, because a first run should not need a file.
 *
 * It holds the same records the SQLite store does, in the same shapes, so
 * swapping the store changes durability and nothing else. It does not survive a
 * restart — which is the one honest difference, and the reason `app-harness run`
 * defaults to SQLite while tests default to this.
 */
export function memoryStore(): Store {
  const runs = new Map<string, RunRecord>();

  function get(runId: string): RunRecord {
    const existing = runs.get(runId);
    if (existing !== undefined) return existing;
    throw new Error(`memoryStore: unknown run '${runId}'`);
  }

  return {
    async createRun(init: RunInit) {
      if (runs.has(init.runId)) return;
      runs.set(init.runId, { init, status: null, steps: [], intents: [], results: [] });
    },

    async appendEvents(runId: string, events: Event[]) {
      const run = get(runId);
      run.events = [...(run.events ?? []), ...events];
    },

    async putIntent(intent: ToolIntent) {
      const run = get(intent.runId);
      const index = run.intents.findIndex((i) => i.idempotencyKey === intent.idempotencyKey);
      if (index >= 0) run.intents[index] = intent;
      else run.intents.push(intent);
    },

    async putResult(result: ToolResultRecord) {
      const run = get(result.runId);
      const index = run.results.findIndex((r) => r.idempotencyKey === result.idempotencyKey);
      if (index >= 0) run.results[index] = result;
      else run.results.push(result);
    },

    async putStep(step: StepRecord) {
      const run = get(step.runId);
      const index = run.steps.findIndex((s) => s.step === step.step);
      if (index >= 0) run.steps[index] = step;
      else run.steps.push(step);
      run.steps.sort((a, b) => a.step - b.step);
    },

    async getRun(runId: string, opts?: { events?: boolean }) {
      const run = runs.get(runId);
      if (run === undefined) return null;
      const copy: RunRecord = {
        init: run.init,
        status: run.status,
        steps: [...run.steps],
        intents: [...run.intents],
        results: [...run.results],
        ...(run.reason === undefined ? {} : { reason: run.reason }),
        ...(run.output === undefined ? {} : { output: run.output }),
        ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
        ...(run.wireBytes === undefined ? {} : { wireBytes: run.wireBytes }),
      };
      if (opts?.events === true) copy.events = [...(run.events ?? [])];
      return copy;
    },

    async listRuns(opts?: { limit?: number }) {
      const all = [...runs.values()].sort((a, b) => b.init.startedAt - a.init.startedAt);
      return all.slice(0, opts?.limit ?? 50).map((r) => r.init);
    },

    async finishRun(runId, patch) {
      const run = get(runId);
      run.status = patch.status;
      run.endedAt = patch.endedAt;
      if (patch.reason !== undefined) run.reason = patch.reason;
      if (patch.output !== undefined) run.output = patch.output;
      if (patch.wireBytes !== undefined) run.wireBytes = patch.wireBytes;
    },
  };
}
