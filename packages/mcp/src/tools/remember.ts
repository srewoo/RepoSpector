import { finalFindings, toRemembered } from '../final.js';
import type { StoredRun } from '../store.js';
import type { ToolContext } from './util.js';

/**
 * Carries the previous review's findings in files a re-review did not cover, then remembers this
 * review (its findings plus the carried ones) for the next re-review. Done once per run; a failure
 * here never fails the review.
 */
export async function rememberReview(c: ToolContext, entry: StoredRun): Promise<void> {
  if (entry.carried !== undefined || !entry.historyKey) return;
  const findings = finalFindings(entry);
  if (!findings) return;
  try {
    const previous = c.history.get(entry.historyKey);
    const covered = new Set(entry.plan.incremental?.files ?? []);
    entry.carried = entry.plan.incremental && previous ? previous.findings.filter((f) => !covered.has(f.file)) : [];
    const head = entry.plan.head === 'worktree' ? await c.requireRepo().resolveCommit('HEAD') : entry.plan.head;
    c.history.remember(entry.historyKey, { head, at: new Date().toISOString(), findings: [...findings.map(toRemembered), ...entry.carried] });
  } catch (e) {
    entry.carried ??= [];
    console.error('[repospector] could not remember the review:', (e as Error).message);
  }
}
