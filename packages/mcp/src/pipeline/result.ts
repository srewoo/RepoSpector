import { checksLine, inHighTier } from '@repospector/core';
import type { ReviewFinding } from '@repospector/pipeline';
import { checkSummary } from '../checks.js';
import type { StoredRun } from '../store.js';
import { passNames } from './deps.js';
import type { McpRecord } from './session.js';

const SEVERITY = { high: 'high', medium: 'medium', low: 'low' } as const;

/** A finding as other parts of the server need it (posting, feedback, the re-review history). */
export function severityOf(f: Pick<ReviewFinding, 'impact'>): 'high' | 'medium' | 'low' {
  return f.impact ? SEVERITY[f.impact] : 'medium';
}

function findingView(f: ReviewFinding, model: string | undefined) {
  return {
    id: f.id,
    file: f.file,
    line: f.line,
    claim: f.claim,
    status: f.status,
    ...(f.suspectedBecause ? { suspectedBecause: f.suspectedBecause } : {}),
    ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
    ...(f.impact ? { impact: f.impact } : {}),
    category: f.category,
    ...(f.source ? { foundBy: f.source === 'focus' ? `${f.area} pass` : f.source === 'ci' ? 'a submitted check result' : f.source === 'rules' ? 'team-rules pass' : 'linked-issue pass' } : f.fromContext ? { foundBy: 'repository-context pass' } : {}),
    ...(f.location ? { outsideTheDiff: f.location } : {}),
    ...(f.corroboration ? { alsoFlaggedBy: f.corroboration } : {}),
    ...(inHighTier(f, model) ? { highConfidence: true } : {}),
    fingerprint: f.fingerprint,
  };
}

function notCovered(entry: StoredRun): string[] {
  const { plan } = entry;
  const out: string[] = [];
  if (!entry.issues?.length) out.push('requirements: no linked issue or ticket was provided');
  if (!entry.checks) out.push('checks: no CI results or local check output was provided');
  if (!plan.inputs.rules.files.length) out.push('team rules: no rules file found in the reviewed revision');
  for (const p of plan.diffOnly ?? []) out.push(`${p}: reviewed from its diff hunks only (too large to provide whole); code outside the hunks was not seen`);
  return out;
}

/** The pipeline's notes, with its check line replaced so a check of unknown outcome is not called running or passed. */
function notesOf(entry: StoredRun, record: McpRecord): readonly string[] {
  const results = entry.checks?.results;
  if (!results) return record.notes;
  return record.notes.map((n) => (n === checksLine(results) ? checkSummary(results) : n));
}

/** The finished review as the agent shows it: findings most likely first, what was covered, and the pipeline's notes. */
export function formatResult(entry: StoredRun, record: McpRecord) {
  const { plan } = entry;
  const findings = (record.findings ?? []).map((f) => findingView(f, record.verifiedBy));
  const count = (pred: (f: (typeof findings)[number]) => boolean): number => findings.filter(pred).length;
  return {
    status: 'done' as const,
    runId: record.id,
    ...(record.summary ? { walkthrough: record.summary } : {}),
    findings,
    ...(entry.carried?.length ? { carriedOver: { note: `Earlier findings in files this re-review did not cover (since ${plan.incremental?.since.slice(0, 12)}); they still stand.`, findings: entry.carried } } : {}),
    coverage: {
      reviewedFiles: plan.files.map((f) => f.path),
      passes: passNames(plan, Boolean(entry.issues?.length)),
      skipped: plan.skipped,
      notIncluded: plan.notIncluded,
      ...(plan.diffOnly ? { diffOnly: plan.diffOnly } : {}),
      notCovered: notCovered(entry),
      ...(plan.incremental ? { incremental: plan.incremental } : {}),
    },
    notes: notesOf(entry, record),
    summary: `${count((f) => 'highConfidence' in f)} high-confidence, ${count((f) => f.status === 'verified')} verified, ${count((f) => f.status === 'suspected')} suspected and ${count((f) => f.status === 'unchecked')} unchecked finding(s), most likely first; ${plan.files.length} file(s) reviewed${plan.notIncluded.length ? `, ${plan.notIncluded.length} not reviewed (size limit)` : ''}${plan.diffOnly?.length ? `, ${plan.diffOnly.length} from the diff only` : ''}.`,
    next: 'Show the walkthrough, then the findings in this order with file:line, claim, status and impact; say plainly what was not covered. Nothing was hidden: suspected findings come last with the reason. Post (post_review) or record reactions (record_feedback) only when the user asks.',
  };
}
