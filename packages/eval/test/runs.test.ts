import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { complete, fetchPrDiff } = vi.hoisted(() => ({ complete: vi.fn(), fetchPrDiff: vi.fn() }));
// The two outside calls: the model CLI and GitHub. No test here may reach either.
vi.mock('../src/llm.js', () => ({
  ClaudeCliClient: class {
    totalCostUsd = 0;
    calls = 0;
    complete = complete;
  },
}));
vi.mock('../src/martian.js', async (original) => ({ ...(await original<typeof import('../src/martian.js')>()), fetchPrDiff }));

import { runBaseline } from '../src/baseline-run.js';
import { calibrate, scoredFindings } from '../src/calibrate.js';
import { importCases, runMerge } from '../src/martian-offline.js';
import { runVerify } from '../src/verify-run.js';

const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
const caseOf = (n: number) => ({ id: url(n), repo: 'o/r', number: n, title: `T${n}`, golden: [] });
const finding = (file: string, line: number, claim: string) => ({ file, line, claim });
const tmp = (): string => mkdtempSync(join(tmpdir(), 'rs-runs-'));
const put = (path: string, v: unknown): void => writeFileSync(path, JSON.stringify(v));
const get = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const reply = (v: unknown) => ({ text: typeof v === 'string' ? v : JSON.stringify(v), costUsd: 0, turns: 1 });

beforeEach(() => {
  complete.mockReset();
  fetchPrDiff.mockReset().mockResolvedValue('diff --git a/a.ts b/a.ts\n');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('runBaseline', () => {
  it('stores each review, records failures, and redoes only the failed ones on resume', async () => {
    const dir = tmp();
    complete.mockImplementation(async (prompt: string) => reply(prompt.includes('T1') ? [finding('a.ts', 1, 'x')] : 'no json here'));
    await runBaseline([caseOf(1), caseOf(2)], dir, 'm', 'plain');
    const first = get(join(dir, 'predictions.json'));
    expect(first[url(1)]).toEqual({ findings: [finding('a.ts', 1, 'x')], truncated: false });
    expect(first[url(2)]).toMatchObject({ findings: null, error: 'unparseable reply: no json here' });
    expect(get(join(dir, 'manifest.json'))).toMatchObject({ reviewer: 'baseline-single-pass', model: 'm', cases: [url(1), url(2)] });

    complete.mockReset().mockResolvedValue(reply([]));
    await runBaseline([caseOf(1), caseOf(2)], dir, 'm', 'plain');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toContain('PR title: T2');
    expect(get(join(dir, 'predictions.json'))[url(2)]).toEqual({ findings: [], truncated: false });
  });

  it('records a diff that cannot be fetched, and refuses to resume with another model', async () => {
    const dir = tmp();
    fetchPrDiff.mockRejectedValue(new Error('gh: not found'));
    await runBaseline([caseOf(1)], dir, 'm', 'plain');
    expect(get(join(dir, 'predictions.json'))[url(1)]).toEqual({ findings: null, truncated: false, error: 'gh: not found' });
    await expect(runBaseline([caseOf(1)], dir, 'other', 'plain')).rejects.toThrow(/different model/);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('runVerify', () => {
  const source = (): string => {
    const from = tmp();
    put(join(from, 'predictions.json'), { [url(1)]: { findings: [finding('a.ts', 1, 'x'), finding('b.ts', 2, 'y')], truncated: true } });
    return from;
  };

  it('drops refuted findings with the reason, and skips finished cases on resume', async () => {
    const [from, dir] = [source(), tmp()];
    complete.mockResolvedValue(reply([{ index: 0, keep: false, reason: 'guarded' }]));
    await runVerify([caseOf(1), caseOf(2)], from, dir, 'm', false);
    const got = get(join(dir, 'predictions.json'));
    expect(got[url(1)]).toMatchObject({ findings: [finding('b.ts', 2, 'y')], truncated: true, dropped: [{ index: 0, reason: 'guarded' }], unverified: 1 });
    expect(got[url(2)]).toMatchObject({ findings: null, error: 'no source findings' });
    await runVerify([caseOf(1), caseOf(2)], from, dir, 'm', false);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('keeps every finding when the verifier fails or its reply cannot be read', async () => {
    const from = source();
    const [failed, garbled] = [tmp(), tmp()];
    complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(reply('sorry'));
    await runVerify([caseOf(1)], from, failed, 'm', false);
    await runVerify([caseOf(1)], from, garbled, 'm', false);
    expect(get(join(failed, 'predictions.json'))[url(1)]).toMatchObject({ error: 'verify failed, kept all: timeout' });
    expect(get(join(garbled, 'predictions.json'))[url(1)]).toMatchObject({ error: 'verifier reply unparseable; kept all' });
    for (const dir of [failed, garbled]) expect(get(join(dir, 'predictions.json'))[url(1)].findings).toHaveLength(2);
  });
});

describe('runMerge', () => {
  it('joins two passes, keeps one when the other failed, and reports a case both failed', () => {
    const [a, b, out] = [tmp(), tmp(), join(tmp(), 'merged')];
    put(join(a, 'predictions.json'), { [url(1)]: { findings: [finding('a.ts', 10, 'null deref')], truncated: false }, [url(2)]: { findings: null, truncated: false } });
    put(join(b, 'predictions.json'), { [url(1)]: { findings: [finding('z.ts', 90, 'leak')], truncated: true }, [url(2)]: { findings: [finding('c.ts', 3, 'race')], truncated: false } });
    runMerge([caseOf(1), caseOf(2), caseOf(3)], a, b, out);
    const got = get(join(out, 'predictions.json'));
    expect(got[url(1)].findings.map((f: { file: string }) => f.file).sort()).toEqual(['a.ts', 'z.ts']);
    expect(got[url(1)].truncated).toBe(true);
    expect(got[url(2)].findings).toEqual([finding('c.ts', 3, 'race')]);
    expect(got[url(3)]).toEqual({ findings: null, truncated: false, error: 'both passes failed' });
    expect(get(join(out, 'manifest.json'))).toMatchObject({ first: a, second: b });
  });
});

describe('importCases', () => {
  const pr = (n: number) => ({ pr_title: `T${n}`, url: url(n), comments: [{ comment: `bug ${n}`, severity: 'High' }] });

  it('reads every JSON file of a benchmark dir in name order', () => {
    const dir = tmp();
    const out = join(tmp(), 'cases.json');
    put(join(dir, 'b.json'), [pr(2)]);
    put(join(dir, 'a.json'), [pr(1)]);
    writeFileSync(join(dir, 'notes.md'), 'not json');
    importCases(dir, out, false);
    expect((get(out) as unknown as { id: string }[]).map((c) => c.id)).toEqual([url(1), url(2)]);
  });

  it('reads only golden files of a regression dir', () => {
    const dir = tmp();
    const out = join(tmp(), 'cases.json');
    const evidence = { fix_url: url(40), fix_kind: 'fix', quote: 'This fixes the hang introduced in #12.', original_locations: [{ file: 'client.go', lines: '10-20' }] };
    const comments = [{ comment: 'Retry loop in client.go never resets the backoff, so the second request waits forever.', severity: 'High' }];
    put(join(dir, 'golden-1.json'), [{ ...pr(12), comments, language: 'go', merged_at: '2025-09-01T10:00:00Z', changed_lines: 120, evidence }]);
    put(join(dir, 'verification.json'), { not: 'a case' });
    importCases(dir, out, true);
    expect(get(out)).toMatchObject([{ id: url(12), repo: 'o/r', number: 12 }]);
  });
});

describe('calibration of judged runs', () => {
  const run = (matches?: unknown): string => {
    const dir = tmp();
    mkdirSync(join(dir, 'all'));
    put(join(dir, 'records.json'), {
      [url(1)]: { status: 'done', findings: [{ ...finding('a.ts', 1, 'real'), confidence: 90 }, { ...finding('b.ts', 2, 'false'), confidence: 60 }, finding('c.ts', 3, 'unscored')] },
      [url(2)]: { status: 'failed', findings: [{ ...finding('d.ts', 4, 'x'), confidence: 90 }] },
      [url(3)]: { status: 'done', findings: [{ ...finding('e.ts', 5, 'never judged'), confidence: 90 }] },
    });
    put(join(dir, 'all', 'report-j.json'), { perCase: { [url(1)]: { matches }, [url(2)]: { matches: [] } } });
    return dir;
  };

  it('counts only finished, judged cases, by whether the judge matched the finding', () => {
    const dir = run([{ golden: 'g', candidate: 'a.ts:1 — real' }]);
    expect(scoredFindings([dir], 'j')).toEqual([{ confidence: 90, real: true }, { confidence: 60, real: false }, { confidence: undefined, real: false }]);
    expect(calibrate([dir, dir], 'j').map((b) => [b.min, b.findings, b.real])).toEqual([[0, 0, 0], [50, 2, 0], [70, 0, 0], [85, 2, 2]]);
  });

  it('refuses a report made before match pairs were stored', () => {
    expect(() => scoredFindings([run()], 'j')).toThrow(/re-run judge/);
  });
});
