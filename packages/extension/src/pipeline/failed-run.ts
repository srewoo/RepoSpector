import { newRun, type RunRecord } from '@repospector/pipeline';
import type { StartMessage } from './messages.js';

export interface FailureDeps {
  readonly getRun: (id: string) => Promise<RunRecord | undefined>;
  /** Saves the record and tells the panel. */
  readonly save: (run: RunRecord) => Promise<void>;
}

/**
 * Records that a job died outside the pipeline's own error handling, so the panel shows a reason
 * instead of waiting forever. A finished review stays finished: a failed fix request is noted on
 * its finding.
 */
export async function recordFailure(m: StartMessage, reason: string, deps: FailureDeps): Promise<void> {
  const existing = await deps.getRun(m.runId);
  if (m.fixFindingId) {
    if (existing?.status !== 'done') return;
    return deps.save({ ...existing, findings: (existing.findings ?? []).map((f) => (f.id === m.fixFindingId ? { ...f, fixUnavailable: reason } : f)) });
  }
  if (existing?.status === 'done') return;
  const stub = { id: m.provider, model: m.model, complete: () => Promise.reject(new Error(reason)) };
  const run = existing ?? newRun(m.runId, m.target, stub, Date.now());
  await deps.save({ ...run, status: 'failed', updatedAt: Date.now(), error: { kind: 'unknown', message: `The review stopped with an error: ${reason}`, retryable: true } });
}
