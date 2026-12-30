import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@repospector/pipeline';
import { deleteRun, feedbackRows, getRun, KEEP_FEEDBACK, latestRunFor, putFeedback, putRun, pruneRuns, type FeedbackRow } from '../src/pipeline/store.js';
import { fakeIndexedDB } from './helpers/fake-idb.js';

let idb: ReturnType<typeof fakeIndexedDB>;
beforeEach(() => {
  idb = fakeIndexedDB();
  vi.stubGlobal('indexedDB', idb);
});

const target = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 } as const;
const run = (id: string, startedAt: number): RunRecord => ({ id, target, provider: 'ollama', model: 'm', status: 'failed', step: 'review', startedAt, updatedAt: startedAt, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: null, notes: [], diff: 'secret diff' });
const row = (i: number): FeedbackRow => ({ key: `fp-${i}`, choice: 'useful', repo: 'github.com/o/r', entry: { fingerprint: `fp-${i}`, category: 'logic', severity: 'medium', claim: 'c', file: 'a.ts', reaction: 'accepted', reason: '', at: new Date(1_700_000_000_000 + i * 1000).toISOString() } });

describe('run store', () => {
  it('deletes one run and its diff', async () => {
    await putRun(run('a', 1));
    await putRun(run('b', 2));
    await deleteRun('b');
    expect(await getRun('b')).toBeUndefined();
    expect((await latestRunFor(target))?.id).toBe('a');
  });
  it('keeps the newest 50 runs', async () => {
    for (let i = 0; i < 53; i++) await putRun(run(`r${i}`, i));
    await pruneRuns();
    expect(idb.rows('runs')).toHaveLength(50);
    expect(await getRun('r2')).toBeUndefined();
    expect(await getRun('r3')).toBeDefined();
  });
});

describe('feedback store', () => {
  it('keeps only the newest reactions, whatever order they were written in', async () => {
    for (let i = 1; i <= KEEP_FEEDBACK; i++) await putFeedback(row(i));
    await putFeedback(row(KEEP_FEEDBACK + 1));
    await putFeedback(row(0));
    const keys = (await feedbackRows()).map((r) => r.key);
    expect(keys).toHaveLength(KEEP_FEEDBACK);
    expect(keys).toContain(`fp-${KEEP_FEEDBACK + 1}`);
    expect(keys).not.toContain('fp-0');
    expect(keys).not.toContain('fp-1');
  });
});
