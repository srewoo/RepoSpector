import { describe, expect, it } from 'vitest';
import { anchorFindings, partIndexFor, splitForReview } from '../src/diff-parts.js';

const file = (path: string, body: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n a\n+${body}\n`;

describe('splitForReview', () => {
  it('returns the diff untouched when it fits', () => {
    const d = file('a.ts', 'x') + file('b.ts', 'y');
    expect(splitForReview(d, 10_000)).toEqual({ parts: [d], cutFiles: [], droppedFiles: [] });
  });

  it('packs whole files into parts no larger than the limit, in order', () => {
    const a = file('a.ts', 'x'.repeat(300));
    const b = file('b.ts', 'y'.repeat(300));
    const c = file('c.ts', 'z'.repeat(300));
    const s = splitForReview(a + b + c, a.length + b.length + 10);
    expect(s.parts).toEqual([a + b, c]);
    expect(s.cutFiles).toEqual([]);
  });

  it('cuts a single file that is larger than the limit and names it', () => {
    const big = file('big.ts', 'x'.repeat(2_000));
    const s = splitForReview(file('a.ts', 'x') + big, 500);
    expect(s.parts).toHaveLength(2);
    expect(s.parts[1]?.length).toBe(500);
    expect(s.cutFiles).toEqual(['big.ts']);
  });

  it('stops at the part cap and names the files left out', () => {
    const d = ['a', 'b', 'c', 'd'].map((n) => file(`${n}.ts`, 'x'.repeat(300))).join('');
    const s = splitForReview(d, 400, 2);
    expect(s.parts).toHaveLength(2);
    expect(s.droppedFiles).toEqual(['c.ts', 'd.ts']);
  });
});

describe('anchorFindings', () => {
  const diff = file('src/app/a.ts', 'x') + file('lib/b.ts', 'y');

  it('keeps a finding on a line of the diff as it is', () => {
    expect(anchorFindings([{ file: 'src/app/a.ts', line: 2, claim: 'c' }], diff)).toEqual([{ file: 'src/app/a.ts', line: 2, claim: 'c' }]);
  });

  it('repairs a/ b/ ./ prefixes and unique partial paths', () => {
    const out = anchorFindings(
      [
        { file: 'b/src/app/a.ts', line: 2, claim: 'c' },
        { file: './lib/b.ts', line: 1, claim: 'c' },
        { file: 'app/a.ts', line: 2, claim: 'c' },
        { file: '/repo/checkout/lib/b.ts', line: 2, claim: 'c' },
      ],
      diff,
    );
    expect(out.map((f) => f.file)).toEqual(['src/app/a.ts', 'lib/b.ts', 'src/app/a.ts', 'lib/b.ts']);
    expect(out.every((f) => f.location === undefined)).toBe(true);
  });

  it('does not guess when a partial path matches two files', () => {
    const two = file('x/util.ts', 'x') + file('y/util.ts', 'y');
    expect(anchorFindings([{ file: 'util.ts', line: 1, claim: 'c' }], two)[0]).toMatchObject({ file: 'util.ts', location: 'file-not-in-diff' });
  });

  it('flags, and never drops, findings outside the diff', () => {
    const out = anchorFindings(
      [
        { file: 'other/z.ts', line: 3, claim: 'c' },
        { file: 'lib/b.ts', line: 90, claim: 'c' },
        { file: 'lib/b.ts', line: 0, claim: 'c' },
      ],
      diff,
    );
    expect(out.map((f) => f.location)).toEqual(['file-not-in-diff', 'line-not-in-diff', 'line-not-in-diff']);
    expect(out).toHaveLength(3);
  });
});

describe('partIndexFor', () => {
  it('finds the part that holds a file, defaulting to the first', () => {
    const parts = [file('a.ts', 'x'), file('b.ts', 'y')];
    const at = partIndexFor(parts);
    expect([at('a.ts'), at('b.ts'), at('nowhere.ts')]).toEqual([0, 1, 0]);
  });
});
