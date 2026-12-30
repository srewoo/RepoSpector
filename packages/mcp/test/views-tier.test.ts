import { describe, expect, it } from 'vitest';
import type { JudgeResult } from '@repospector/core';
import type { ReviewPlan } from '../src/plan.js';
import { formatFinal } from '../src/views.js';

const kept = (id: string, status: 'verified' | 'suspected', verifierConfidence?: number) => ({
  id,
  file: 'a.ts',
  startLine: 1,
  endLine: 1,
  severity: 'medium',
  category: 'logic',
  claim: `claim ${id}`,
  reasoning: 'r',
  evidence: [],
  status,
  verdict: { reason: 'checked', ...(verifierConfidence === undefined ? {} : { confidence: verifierConfidence }) },
  fingerprint: id,
  confidence: (verifierConfidence ?? 70) / 100,
  expectedPrecision: null,
});

describe('formatFinal high-confidence tier', () => {
  it('marks only verified findings the verifier scored 90 or more, and counts them in the summary', () => {
    const result = { kept: [kept('a', 'verified', 95), kept('b', 'verified', 89), kept('c', 'suspected', 99), kept('d', 'verified')], dropped: [] } as unknown as JudgeResult;
    const plan = { files: [{ path: 'a.ts' }], skipped: [], notIncluded: [] } as unknown as ReviewPlan;
    const out = formatFinal(result, plan, ['logic']);
    expect(out.findings.map((f) => [f.id, f.highConfidence ?? false])).toEqual([['a', true], ['b', false], ['c', false], ['d', false]]);
    expect(out.findings).toHaveLength(4);
    expect(out.summary).toMatch(/^1 high-confidence, 3 verified and 1 suspected finding\(s\)/);
  });

  it('marks a finding where a submitted check also reported a problem, and counts it as high confidence when verified and scored 70+', () => {
    const result = { kept: [kept('a', 'verified', 40), kept('b', 'suspected', 40), kept('c', 'verified', 75)], dropped: [] } as unknown as JudgeResult;
    const plan = { files: [{ path: 'a.ts' }], skipped: [], notIncluded: [], reviewedDiff: '' } as unknown as ReviewPlan;
    const checks = { results: [{ name: 'tsc', status: 'failed' as const, diagnostics: [{ source: 'tsc', file: 'a.ts', line: 1, level: 'error' as const, message: 'TS2345' }] }], diagnostics: [] };
    const out = formatFinal(result, plan, ['logic'], [], { checks });
    // One report backs one finding: of three at the same line, the one the verifier scored highest.
    expect(out.findings.map((f) => [f.id, f.alsoFlaggedBy?.source, f.highConfidence ?? false])).toEqual([['a', undefined, false], ['b', undefined, false], ['c', 'tsc', true]]);
    expect(formatFinal(result, plan, ['logic']).findings.every((f) => f.alsoFlaggedBy === undefined)).toBe(true);
  });
});
