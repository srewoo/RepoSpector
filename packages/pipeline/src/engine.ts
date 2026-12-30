import type { ReviewTarget } from '@repospector/core';
import { ReplyError, RunContext, type EngineDeps } from './context.js';
import { ProviderError, type ModelProvider } from './model.js';
import type { RunError, RunRecord, Step } from './run-types.js';
import { fetchStep } from './steps/fetch.js';
import { contextStep, reviewStep } from './steps/review.js';
import { verifyStep } from './steps/verify.js';
import { filterStep } from './steps/filter.js';

export type { EngineDeps } from './context.js';
export { byConfidence } from './steps/filter.js';
export { estimateReview, type CostEstimate } from './estimate.js';
export type { ContextState, FindingSource, PostRecord, PrExtras, RepoContext, ReviewFinding, RunError, RunRecord, RunStatus, Step } from './run-types.js';

export function newRun<T = ReviewTarget>(id: string, target: T, provider: ModelProvider, now: number): RunRecord<T> {
  return { id, target, provider: provider.id, model: provider.model, status: 'running', step: 'fetch', startedAt: now, updatedAt: now, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: null, notes: [] };
}

function toRunError(e: unknown): RunError {
  if (e instanceof ProviderError) return { kind: e.kind, message: e.message, retryable: e.retryable, ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) };
  if (e instanceof ReplyError) return { kind: 'reply', message: e.message, retryable: true };
  const status = (e as { status?: unknown }).status;
  if (typeof status === 'number') return { kind: status === 401 || status === 403 ? 'auth' : 'host', message: (e as Error).message, retryable: status >= 500 || status === 429 };
  return { kind: 'unknown', message: (e as Error).message || 'Unknown error', retryable: true };
}

/**
 * The pipeline, in order. Each step reads what earlier steps left on the record and skips work
 * whose result is already there, so running a stored record again resumes it.
 *
 * fetch: the diff (only files changed since the last review, when there is one), secrets redacted,
 *   plus rules, linked issues and CI results.
 * context: code from other files that the diff calls.
 * review: the measured review pass, and beside it the context, rules, linked-issue and focused
 *   passes and a walkthrough.
 * verify: a verifier that labels and scores every finding (it never drops one).
 * filter: tool reports, the team's feedback, ranking, and the notes shown with the result.
 */
const STEPS: readonly { readonly id: Step; readonly run: <T>(ctx: RunContext<T>) => Promise<void> }[] = [
  { id: 'fetch', run: fetchStep },
  { id: 'context', run: contextStep },
  { id: 'review', run: reviewStep },
  { id: 'verify', run: verifyStep },
  { id: 'filter', run: filterStep },
];

/**
 * A stored record resumed with another review model: what the earlier model wrote is not passed off
 * as this one's. The diff and the inputs read from the host are kept; every model result is redone.
 */
function forThisModel<T>(input: RunRecord<T>, d: EngineDeps<T>): RunRecord<T> {
  if (input.provider === d.provider.id && input.model === d.provider.model) return input;
  const had = input.review !== undefined || input.verdicts !== undefined;
  const notes = had ? [...input.notes, `The review model changed from ${input.model} to ${d.provider.model}, so the review was done again from the start.`] : input.notes;
  return { ...input, provider: d.provider.id, model: d.provider.model, notes, review: undefined, reviewSupport: undefined, contextReview: undefined, rulesReview: undefined, requirementsReview: undefined, focusReviews: undefined, summary: undefined, verdicts: undefined, verdictsKey: undefined, findings: undefined, modelsUsed: undefined };
}

export async function runReview<T = ReviewTarget>(input: RunRecord<T>, d: EngineDeps<T>): Promise<RunRecord<T>> {
  const ctx = new RunContext(forThisModel(input, d), d);
  try {
    for (const step of STEPS) {
      await ctx.save({ step: step.id });
      await step.run(ctx);
    }
  } catch (e) {
    await ctx.save({ status: 'failed', error: toRunError(e) });
  }
  return ctx.run;
}
