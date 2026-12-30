import type { BaselineFinding } from '@repospector/core';
import { mergePasses, similarity } from '@repospector/core';
import { anchorFindings, splitForReview, type AnchoredFinding, type DiffParts } from '../diff-parts.js';
import type { FindingSource, FocusPass, RunRecord } from '../run-types.js';

/** What the review, verify and filter steps all read from the record. */
export interface Inputs {
  readonly title: string;
  readonly diff: string;
  readonly hasDiff: boolean;
  /** A diff that fits one prompt is one part: the measured path. A larger one is reviewed in parts of whole files. */
  readonly split: DiffParts;
}

export function inputsOf(run: RunRecord<unknown>): Inputs {
  const diff = run.diff ?? '';
  return { title: run.title ?? '', diff, hasDiff: diff.trim().length > 0, split: splitForReview(diff) };
}

/**
 * A focused pass looks for another kind of defect on purpose, so its finding next to an existing one
 * is a duplicate only when the two claims also share words. Below this word overlap both are kept
 * (the verifier scores each). A judgment, not a measurement: keeping a near-duplicate costs a line
 * in the list, dropping a different bug costs the bug.
 */
export const FOCUS_SAME_CLAIM = 0.2;
const differentClaims = (a: { readonly claim: string }, b: { readonly claim: string }): boolean => similarity(a.claim, b.claim) < FOCUS_SAME_CLAIM;

export interface Origin {
  readonly source: FindingSource;
  /** The focused pass's area, for source "focus". */
  readonly area?: string;
}

/**
 * Every pass's findings as one list. The plain pass is kept whole (as measured); the others merge
 * into it in a fixed order, each finding remembering its pass. Paths the model wrote slightly
 * differently are repaired first, so the same place merges and markers land.
 */
export function mergedReview(run: RunRecord<unknown>, diff: string, focus: readonly FocusPass[] = []): { review: AnchoredFinding[]; origins: Origin[] } {
  let review: AnchoredFinding[] = anchorFindings(run.review ?? [], diff);
  const origins: Origin[] = review.map(() => ({ source: 'review' }));
  const passes: readonly (readonly [Origin, readonly BaselineFinding[] | undefined])[] = [
    [{ source: 'context' }, run.contextReview],
    [{ source: 'rules' }, run.rulesReview],
    [{ source: 'requirements' }, run.requirementsReview],
    ...focus.map((f) => [{ source: 'focus', area: f.area }, run.focusReviews?.[f.area]] as const),
  ];
  for (const [origin, list] of passes) {
    const merged = mergePasses(review, anchorFindings(list ?? [], diff), origin.source === 'focus' ? differentClaims : undefined);
    origins.push(...merged.slice(review.length).map(() => origin));
    review = merged;
  }
  return { review, origins };
}
