import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pairs, runSecondCheck, secondCheckText, sourceFindings } from '../src/second-check.js';

const JUDGE = 'judge-x';
const ID = 'https://github.com/o/r/pull/1';

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'second-check-'));
  mkdirSync(join(dir, 'all'));
  // Stored ranked (highest confidence first); ids give the review order.
  const findings = [
    { id: 'f2', file: 'b.ts', line: 2, claim: 'real one', status: 'verified', confidence: 90 },
    { id: 'f1', file: 'a.ts', line: 1, claim: 'false one', status: 'verified', confidence: 60 },
    { id: 'f3', file: 'c.ts', line: 3, claim: 'refuted one', status: 'suspected', confidence: 20 },
  ];
  writeFileSync(join(dir, 'records.json'), JSON.stringify({ [ID]: { status: 'done', findings }, 'https://github.com/o/r/pull/2': { status: 'failed' } }));
  writeFileSync(join(dir, 'all', `report-${JUDGE}.json`), JSON.stringify({ perCase: { [ID]: { matches: [{ golden: 'g', candidate: 'b.ts:2 — real one' }] } } }));
  return dir;
}

describe('second check', () => {
  it('lists a run\'s findings in review order with the judge\'s verdict', () => {
    const got = sourceFindings(fixture(), JUDGE).get(ID);
    expect(got?.map((f) => [f.file, f.confidence, f.refuted, f.real])).toEqual([
      ['a.ts', 60, false, false],
      ['b.ts', 90, false, true],
      ['c.ts', 20, true, false],
    ]);
  });

  it('asks the second model once per case, stores verdicts by review index and resumes', async () => {
    const from = fixture();
    const out = mkdtempSync(join(tmpdir(), 'second-out-'));
    const prompts: string[] = [];
    const llm = {
      async complete(prompt: string) {
        prompts.push(prompt);
        return { text: '[{"index":0,"keep":false,"reason":"guarded","confidence":10},{"index":1,"keep":true,"reason":"ok","confidence":95}]', costUsd: 0, turns: 1 };
      },
    };
    const cases = [{ id: ID, repo: 'o/r', number: 1, title: 'T', golden: [] }];
    const diff = async (): Promise<string> => 'diff --git a/a.ts b/a.ts\n';
    await runSecondCheck(cases, [from], out, 'm', llm, JUDGE, diff);
    await runSecondCheck(cases, [from], out, 'm', llm, JUDGE, diff);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('0. a.ts:1 — false one\n1. b.ts:2 — real one\n2. c.ts:3 — refuted one');
    expect(pairs([from], out, JUDGE)).toEqual([
      { real: false, first: 60, firstRefuted: false, second: 10, secondRefuted: true },
      { real: true, first: 90, firstRefuted: false, second: 95, secondRefuted: false },
      { real: false, first: 20, firstRefuted: true, second: undefined, secondRefuted: false },
    ]);
    const text = secondCheckText([from], out, JUDGE);
    expect(text).toContain('findings 3, real 1; scored by both 2');
    expect(text).toContain('refuted (real/refuted): pipeline 0/1 (0.0%) · second 0/1 (0.0%)');
    expect(text).toContain('both 1/1 (100.0%)');
  });
});
