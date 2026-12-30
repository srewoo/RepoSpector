import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_JUDGE, main } from '../src/martian-cli.js';

const golden = [{ comment: 'bug', severity: 'High' }];
const CASES = [1, 2].map((n) => ({ id: `c${n}`, repo: 'o/r', number: n, title: 'T', golden }));

/** A run with a prediction for the first case only; no findings, so no model call is made. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'rs-judge-'));
  const run = join(root, 'run');
  mkdirSync(run);
  writeFileSync(join(root, 'cases.json'), JSON.stringify(CASES));
  writeFileSync(join(run, 'predictions.json'), JSON.stringify({ c1: { findings: [], truncated: false } }));
  return { run, args: ['judge', '--cases', join(root, 'cases.json'), '--run', run] };
}

afterEach(() => vi.restoreAllMocks());

function printed(): () => string {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((s: unknown) => void lines.push(String(s)));
  vi.spyOn(console, 'error').mockImplementation((s: unknown) => void lines.push(String(s)));
  return () => lines.join('\n');
}

describe('judge', () => {
  it('counts and names cases that have no prediction, and prints finding volume', async () => {
    const out = printed();
    const { run, args } = fixture();
    expect(await main(args)).toBe(0);
    expect(out()).toContain('1 case(s) have no prediction and were not scored: c2');
    expect(out()).toContain('findings per case: mean 0.0, total 0');
    expect(JSON.parse(readFileSync(join(run, `report-${DEFAULT_JUDGE}.json`), 'utf8'))).toMatchObject({ cases: 1, missingCases: ['c2'], volume: { total: 0, meanPerCase: 0 } });
  });

  it('fails before judging with --strict', async () => {
    const out = printed();
    const { run, args } = fixture();
    expect(await main([...args, '--strict'])).toBe(1);
    expect(out()).toContain('c2');
    expect(() => readFileSync(join(run, `report-${DEFAULT_JUDGE}.json`))).toThrow();
  });
});
