import { describe, expect, it } from 'vitest';
import { headLinesFromDiff, normalizePr } from '../src/remote/intake.js';
import { MemorySource } from '../src/remote/memory-source.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

// Two hunks: lines 3-6 and 40-42 of the head file are known; a removed line has no head number.
const PATCH = `@@ -3,4 +3,4 @@ export function a() {
   const x = 1;
-  const y = 2;
+  const y = 3;
   return x + y;
 }
@@ -40,2 +40,3 @@ export function b() {
   let z = 0;
+  z += 1;
   return z;
`;

const diff = normalizePr({ headSha: HEAD, baseSha: BASE, files: [{ path: 'src/big.ts', status: 'modified', patch: PATCH }, { path: 'src/other.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b\n' }] }).diff;

describe('headLinesFromDiff', () => {
  it('numbers context and added lines at the head, skips removed lines, and keeps files apart', () => {
    const known = headLinesFromDiff(diff, 'src/big.ts');
    expect([...known.keys()]).toEqual([3, 4, 5, 6, 40, 41, 42]);
    expect(known.get(4)).toBe('  const y = 3;');
    expect(known.get(41)).toBe('  z += 1;');
    expect([...headLinesFromDiff(diff, 'src/other.ts')]).toEqual([[1, 'b']]);
    expect(headLinesFromDiff(diff, 'src/none.ts').size).toBe(0);
  });
});

describe('MemorySource diff-only files', () => {
  it('knows only the hunk lines, collapses the gaps in snippets, and is never verified', () => {
    const source = new MemorySource();
    expect(source.setPartial('src/big.ts', headLinesFromDiff(diff, 'src/big.ts'))).toBeNull();
    expect(source.isPartial('src/big.ts')).toBe(true);
    expect(source.isVerified('src/big.ts')).toBe(false);
    expect(source.lineCount('src/big.ts')).toBe(42);
    expect(source.lines('src/big.ts')?.[0]).toBe('');
    expect(source.firstUnknownLine('src/big.ts', 3, 6)).toBeUndefined();
    expect(source.firstUnknownLine('src/big.ts', 5, 8)).toBe(7);
    expect(source.snippet('src/big.ts', 5, 41)).toBe(
      ['5: ' + '  return x + y;', '6: }', '… lines 7-39 not provided (file reviewed from its diff only) …', '40:   let z = 0;', '41:   z += 1;'].join('\n'),
    );
  });

  it('refuses an empty hunk set and replacing a stored file', () => {
    const source = new MemorySource();
    expect(source.setPartial('src/x.ts', new Map())).toMatch(/no lines/);
    source.set('src/a.ts', 'x\n', true, 2);
    expect(source.setPartial('src/a.ts', new Map([[1, 'x']]))).toMatch(/already provided/);
    expect(source.isPartial('src/a.ts')).toBe(false);
    expect(source.firstUnknownLine('src/a.ts', 1, 1)).toBeUndefined();
  });
});
