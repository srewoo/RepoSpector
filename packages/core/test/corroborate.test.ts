import { describe, expect, it } from 'vitest';
import type { CiCheck, Diagnostic } from '../src/checks.js';
import { corroboratingDiagnostics, corroborationFor, corroborations, inHighTier, toolBacked } from '../src/corroborate.js';

const d = (file: string, line: number, level: Diagnostic['level'] = 'error', message = 'm', source = 'tsc'): Diagnostic => ({ source, file, line, level, message });
const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n keep\n+added\n keep2\n';

describe('corroboratingDiagnostics', () => {
  it('keeps errors anywhere, warnings only on changed lines, and no notices', () => {
    const checks: CiCheck[] = [{ name: 'lint', status: 'failed', diagnostics: [d('b.ts', 40), d('a.ts', 2, 'warning'), d('a.ts', 3, 'warning'), d('a.ts', 2, 'notice')] }];
    expect(corroboratingDiagnostics(checks, DIFF).map((x) => `${x.file}:${x.line}:${x.level}`)).toEqual(['b.ts:40:error', 'a.ts:2:warning']);
    expect(corroboratingDiagnostics(null, DIFF)).toEqual([]);
  });
});

describe('corroborationFor', () => {
  it('matches the same file within two lines of the finding, and nothing further or elsewhere', () => {
    const diags = [d('a.ts', 12, 'error', 'TS2345: wrong type')];
    expect(corroborationFor({ file: 'a.ts', line: 10 }, diags)).toEqual({ source: 'tsc', line: 12, message: 'TS2345: wrong type' });
    expect(corroborationFor({ file: 'a.ts', line: 14 }, diags)?.line).toBe(12);
    expect(corroborationFor({ file: 'a.ts', line: 9 }, diags)).toBeUndefined();
    expect(corroborationFor({ file: 'b.ts', line: 12 }, diags)).toBeUndefined();
    expect(corroborationFor({ file: 'a.ts', line: 1, endLine: 10 }, diags)?.line).toBe(12);
    expect(corroborationFor({ file: 'a.ts', line: 1, endLine: 30 }, diags)?.line).toBe(12);
  });

  it('prefers an error to a nearer warning, then the nearest', () => {
    const got = corroborationFor({ file: 'a.ts', line: 10 }, [d('a.ts', 10, 'warning', 'w'), d('a.ts', 12, 'error', 'far'), d('a.ts', 11, 'error', 'near')]);
    expect(got?.message).toBe('near');
  });
});

describe('corroborations', () => {
  it('gives one tool report to one finding: the nearest, then the higher score', () => {
    const findings = [{ file: 'a.ts', line: 2, confidence: 90 }, { file: 'a.ts', line: 3, confidence: 40 }, { file: 'a.ts', line: 30 }];
    expect(corroborations(findings, [d('a.ts', 3)]).map((c) => c?.line)).toEqual([undefined, 3, undefined]);
    const tied = [{ file: 'a.ts', line: 2, confidence: 40 }, { file: 'a.ts', line: 4, confidence: 90 }];
    expect(corroborations(tied, [d('a.ts', 3)]).map((c) => c?.line)).toEqual([undefined, 3]);
  });

  it('lets two reports back two findings, and keeps an error over a warning for one finding', () => {
    const findings = [{ file: 'a.ts', line: 2 }, { file: 'a.ts', line: 10 }];
    const got = corroborations(findings, [d('a.ts', 2, 'warning', 'w'), d('a.ts', 3, 'error', 'e'), d('a.ts', 10, 'error', 'e2')]);
    expect(got.map((c) => c?.message)).toEqual(['e', 'e2']);
    expect(corroborations([], [d('a.ts', 1)])).toEqual([]);
  });
});

describe('inHighTier', () => {
  const tool = { source: 'tsc', line: 1, message: 'm' };
  it('admits a verified finding at its model\'s cutoff, or one scored 70+ with a tool report at the same place', () => {
    expect(inHighTier({ status: 'verified', confidence: 70, corroboration: tool })).toBe(true);
    expect(inHighTier({ status: 'verified', confidence: 69, corroboration: tool })).toBe(false);
    expect(inHighTier({ status: 'verified', corroboration: tool })).toBe(false);
    expect(inHighTier({ status: 'verified', confidence: 85 }, 'claude-sonnet-5-5')).toBe(true);
    expect(inHighTier({ status: 'verified', confidence: 85 }, 'claude-sonnet-5-6')).toBe(false);
    expect(inHighTier({ status: 'verified', confidence: 85, corroboration: tool }, 'claude-sonnet-5-6')).toBe(true);
    expect(inHighTier({ status: 'verified' })).toBe(false);
  });

  it('never admits a refuted or unchecked finding, even with a tool report', () => {
    expect(inHighTier({ status: 'suspected', confidence: 99, corroboration: tool })).toBe(false);
    expect(inHighTier({ status: 'unchecked', confidence: 99 })).toBe(false);
    expect(toolBacked({ status: 'suspected', confidence: 99, corroboration: tool })).toBe(false);
  });
});
