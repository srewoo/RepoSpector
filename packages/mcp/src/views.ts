import { corroboratingDiagnostics, corroborations, DEFAULT_HIGH_CONFIDENCE, redactSecrets, toolBacked, wrapUntrusted, type Category, type Finding, type JudgeResult } from '@repospector/core';
import { checkSummary } from './checks.js';
import type { StoredRun } from './store.js';
import type { ReviewPlan } from './plan.js';
import type { ReviewSource } from './review-source.js';

const CONTEXT_LINES = 3;
const MAX_CODE_LINES = 120;

/** File paths mentioned by untrusted tool input (findings or verdicts), for preloading only. */
export function referencedFiles(items: readonly unknown[]): string[] {
  const out = new Set<string>();
  const visit = (v: unknown, depth: number): void => {
    if (depth > 3 || typeof v !== 'object' || v === null) return;
    const rec = v as Record<string, unknown>;
    if (typeof rec.file === 'string') out.add(rec.file);
    for (const child of Object.values(rec)) {
      if (Array.isArray(child)) child.slice(0, 20).forEach((c) => visit(c, depth + 1));
      else visit(child, depth + 1);
    }
  };
  items.slice(0, 500).forEach((i) => visit(i, 0));
  // 50 findings x (1 location + 10 evidence ranges) fits under this cap.
  return [...out].slice(0, 600);
}

/** What the verifier sees: the claim and the cited code, not the specialist's reasoning or confidence. */
export function packForVerifier(f: Finding, source: ReviewSource) {
  const blocks: string[] = [];
  let budget = MAX_CODE_LINES;
  for (const e of f.evidence) {
    if (budget <= 0) break;
    const end = Math.min(e.endLine + CONTEXT_LINES, e.startLine - CONTEXT_LINES + budget);
    const code = source.snippet(e.file, e.startLine - CONTEXT_LINES, end);
    budget -= code.split('\n').length;
    blocks.push(`--- ${e.file} ---\n${code}`);
  }
  return {
    id: f.id,
    file: f.file,
    startLine: f.startLine,
    endLine: f.endLine,
    severity: f.severity,
    category: f.category,
    claim: f.claim,
    evidence: f.evidence,
    code: wrapUntrusted('code', redactSecrets(blocks.join('\n'))),
  };
}

export type FinalExtras = Pick<StoredRun, 'summary' | 'checks' | 'carried' | 'issues'>;

/**
 * Verified and scored at or above the cutoff for an unmeasured model (the server cannot see which model
 * the session runs). Small-sample evidence, 15 held-out PRs: with Sonnet 5.5, 7 of 9 verified findings
 * scored 85+ were real and 3 of 3 at 90+, against 20 of 46 verified overall (PLAN.md 2026-12-24).
 */
const isHighConfidence = (f: { readonly status: string; readonly verdict: { readonly confidence?: number | undefined } }): boolean =>
  f.status === 'verified' && f.verdict.confidence !== undefined && f.verdict.confidence >= DEFAULT_HIGH_CONFIDENCE;

type Skipped = readonly { specialist: Category; reason: string }[];

function findingViews(result: JudgeResult, plan: ReviewPlan, extras: FinalExtras) {
  // A submitted check result at the same place (matched by position, in code). It may be about another problem.
  const backing = corroborations(
    result.kept.map((f) => ({ file: f.file, line: f.startLine, endLine: f.endLine, confidence: f.verdict.confidence })),
    corroboratingDiagnostics(extras.checks?.results, plan.reviewedDiff ?? ''),
  );
  return result.kept.map((f, i) => ({
    id: f.id,
    file: f.file,
    startLine: f.startLine,
    endLine: f.endLine,
    severity: f.severity,
    category: f.category,
    claim: f.claim,
    basis: f.reasoning,
    evidence: f.evidence,
    ...(f.fix ? { fix: f.fix } : {}),
    status: f.status,
    ...(f.suspectedBecause ? { suspectedBecause: f.suspectedBecause } : {}),
    verification: f.verdict.reason,
    ...(f.verdict.impact ? { impact: f.verdict.impact } : {}),
    fingerprint: f.fingerprint,
    confidence: f.confidence,
    ...(backing[i] ? { alsoFlaggedBy: backing[i] } : {}),
    ...(isHighConfidence(f) || toolBacked({ status: f.status, confidence: f.verdict.confidence, corroboration: backing[i] }) ? { highConfidence: true } : {}),
    expectedPrecision: f.expectedPrecision,
    confidenceLabel: f.expectedPrecision === null ? `uncalibrated confidence ${f.confidence.toFixed(2)}` : `expected precision ${(f.expectedPrecision * 100).toFixed(0)}%`,
  }));
}

function notCoveredOf(plan: ReviewPlan, specialists: readonly Category[], skipped: Skipped, extras: FinalExtras): string[] {
  const out = extras.issues?.length ? [] : ['requirements: no linked issue or ticket was provided'];
  if (!extras.checks) out.push('checks: no CI results or local check output was provided');
  if (!specialists.includes('rules')) out.push('team rules: none found, or not run at this depth');
  for (const p of plan.diffOnly ?? []) out.push(`${p}: reviewed from its diff hunks only (too large to provide whole); code outside the hunks was not seen`);
  for (const s of skipped) out.push(`${s.specialist}: the specialist did not run (${s.reason}); this area was not reviewed`);
  return out;
}

function summaryLine(findings: ReturnType<typeof findingViews>, merged: number, plan: ReviewPlan, skipped: Skipped): string {
  const count = (pred: (f: (typeof findings)[number]) => boolean): number => findings.filter(pred).length;
  const notIncluded = plan.notIncluded.length ? `, ${plan.notIncluded.length} file(s) not reviewed (size limit)` : '';
  const diffOnly = plan.diffOnly?.length ? `, ${plan.diffOnly.length} from the diff only` : '';
  const notRun = skipped.length ? `; not reviewed by: ${skipped.map((s) => s.specialist).join(', ')}` : '';
  return `${count((f) => f.highConfidence === true)} high-confidence, ${count((f) => f.status === 'verified')} verified and ${count((f) => f.status === 'suspected')} suspected finding(s), most likely first, ${merged} duplicate(s) merged, ${plan.files.length} file(s) reviewed${notIncluded}${diffOnly}${notRun}.`;
}

export function formatFinal(result: JudgeResult, plan: ReviewPlan, specialists: readonly Category[], skipped: Skipped = [], extras: FinalExtras = {}) {
  const findings = findingViews(result, plan, extras);
  return {
    ...(extras.summary ? { walkthrough: extras.summary } : {}),
    findings,
    ...(extras.checks ? { checks: { summary: checkSummary(extras.checks.results), onChangedLines: extras.checks.diagnostics.map(({ fingerprint: _f, ...d }) => d) } } : {}),
    ...(extras.carried?.length ? { carriedOver: { note: `Earlier findings in files this re-review did not cover (since ${plan.incremental?.since.slice(0, 12)}); they still stand.`, findings: extras.carried } } : {}),
    dropped: result.dropped,
    coverage: {
      reviewedFiles: plan.files.map((f) => f.path),
      specialistsRun: specialists.filter((c) => !skipped.some((s) => s.specialist === c)),
      skipped: plan.skipped,
      notIncluded: plan.notIncluded,
      ...(plan.diffOnly ? { diffOnly: plan.diffOnly } : {}),
      notCovered: notCoveredOf(plan, specialists, skipped, extras),
      ...(plan.incremental ? { incremental: plan.incremental } : {}),
    },
    summary: summaryLine(findings, result.dropped.length, plan, skipped),
  };
}
