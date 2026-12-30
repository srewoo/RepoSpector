import { fromJudged, type Category, type PostableFinding, type PrSummary } from '@repospector/core';
import { toPostable } from '@repospector/pipeline';
import type { RememberedFindingT } from './history.js';
import { severityOf } from './pipeline/result.js';
import type { StoredRun } from './store.js';

/**
 * A finished review's findings in the one shape posting, feedback and the re-review history use,
 * whichever flow produced them: the shared pipeline (review_step) or the older agent-run flow (finalize).
 */
export interface FinalFinding {
  readonly id: string;
  readonly fingerprint: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly claim: string;
  readonly status: 'verified' | 'suspected' | 'unchecked';
  readonly severity: 'high' | 'medium' | 'low' | 'nit';
  readonly category: Category | 'ci';
  readonly postable: PostableFinding;
}

/** Undefined until the review is finished. */
export function finalFindings(entry: StoredRun): FinalFinding[] | undefined {
  const record = entry.session?.record;
  if (record?.status === 'done') {
    return (record.findings ?? []).map((f) => ({ id: f.id, fingerprint: f.fingerprint, file: f.file, startLine: f.line, endLine: f.line, claim: f.claim, status: f.status, severity: severityOf(f), category: f.category, postable: toPostable(f) }));
  }
  return entry.final?.kept.map((f) => ({ id: f.id, fingerprint: f.fingerprint, file: f.file, startLine: f.startLine, endLine: f.endLine, claim: f.claim, status: f.status, severity: f.severity, category: f.category, postable: fromJudged(f) }));
}

export function finalSummary(entry: StoredRun): PrSummary | undefined {
  return entry.session?.record.summary ?? entry.summary;
}

export function toRemembered(f: FinalFinding): RememberedFindingT {
  return { id: f.id, file: f.file, startLine: f.startLine, endLine: f.endLine, severity: f.severity, category: f.category, claim: f.claim, status: f.status, fingerprint: f.fingerprint };
}
