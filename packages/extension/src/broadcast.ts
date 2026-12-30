import type { ReviewTarget } from '@repospector/core';
import type { RunRecord } from '@repospector/pipeline';
import { targetKey } from './pipeline/store.js';

/**
 * Whether a run broadcast is about this pull request. Every panel hears every run's progress; only
 * its own should rebuild it. When that cannot be told (no run id, record gone), it does.
 */
export async function concernsTarget(data: unknown, target: ReviewTarget, getRun: (id: string) => Promise<RunRecord | undefined>): Promise<boolean> {
  const runId = (data as { runId?: unknown } | null)?.runId;
  if (typeof runId !== 'string') return true;
  const run = await getRun(runId);
  return !run || targetKey(run.target) === targetKey(target);
}
