import { describe, expect, it } from 'vitest';
import { checkRange, type LineSource } from '../src/evidence.js';

/** src/big.ts is known only at lines 10-14 (one diff hunk); src/a.ts is a whole file. */
const source: LineSource = {
  lineCount: (p) => ({ 'src/a.ts': 20, 'src/big.ts': 14 } as Record<string, number>)[p],
  firstUnknownLine: (p, start, end) => {
    if (p !== 'src/big.ts') return undefined;
    for (let n = start; n <= end; n++) if (n < 10) return n;
    return undefined;
  },
};

describe('checkRange', () => {
  it('accepts lines of a whole file and known lines of a diff-only file', () => {
    expect(checkRange({ file: 'src/a.ts', startLine: 1, endLine: 20 }, source)).toEqual({ ok: true });
    expect(checkRange({ file: 'src/big.ts', startLine: 10, endLine: 14 }, source)).toEqual({ ok: true });
  });

  it('refuses lines of a diff-only file that were not in its hunks, naming the first one', () => {
    const r = checkRange({ file: 'src/big.ts', startLine: 8, endLine: 11 }, source);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/src\/big\.ts:8 was not provided.*diff only/);
  });

  it('still refuses missing files and lines past the end', () => {
    expect(checkRange({ file: 'src/x.ts', startLine: 1, endLine: 1 }, source).ok).toBe(false);
    expect(checkRange({ file: 'src/big.ts', startLine: 14, endLine: 15 }, source).ok).toBe(false);
  });

  it('works with sources that do not implement firstUnknownLine', () => {
    expect(checkRange({ file: 'src/a.ts', startLine: 2, endLine: 3 }, { lineCount: () => 5 })).toEqual({ ok: true });
  });
});
