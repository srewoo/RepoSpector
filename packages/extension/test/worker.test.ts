import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@repospector/pipeline';
import { fakeChannel } from './helpers/fake-chrome.js';
import { fakeIndexedDB } from './helpers/fake-idb.js';

const target = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 } as const;
/** Passes the message schema, but the Gemini provider refuses the id when constructed. */
const start = { type: 'review:start', runId: 'run-00000001', target, apiBase: 'https://api.github.com', provider: 'gemini', model: 'Gemini_X', apiKey: 'k', prices: null };

let sent: { type: string }[];
let scope: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(m: { type: string }): void };

beforeEach(async () => {
  vi.resetModules();
  sent = [];
  scope = { onmessage: null, postMessage: (m) => sent.push(m) };
  vi.stubGlobal('self', scope);
  vi.stubGlobal('indexedDB', fakeIndexedDB());
  vi.stubGlobal('BroadcastChannel', fakeChannel().Channel);
  await import('../src/pipeline/worker.js');
}, 60_000); // the first import is slow on a loaded machine

const finished = () => vi.waitFor(() => expect(sent.map((m) => m.type)).toContain('finished'));

describe('review worker', () => {
  it('saves a failed run with a readable error when it fails before the review starts', async () => {
    scope.onmessage!({ data: start });
    await finished();
    const { getRun } = await import('../src/pipeline/store.js');
    const run = await getRun(start.runId);
    expect(run?.status).toBe('failed');
    expect(run?.error?.message).toContain('invalid Gemini model id');
    expect(run?.target).toEqual(target);
  });

  it('leaves a finished review alone when a fix request fails, and says why on the finding', async () => {
    const { getRun, putRun } = await import('../src/pipeline/store.js');
    const done: RunRecord = { id: start.runId, target, provider: 'gemini', model: 'm', status: 'done', step: 'filter', startedAt: 1, updatedAt: 1, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: null, notes: [], findings: [{ id: 'f1', file: 'a.ts', line: 1, claim: 'c', status: 'verified', fingerprint: 'fp', category: 'logic' }] };
    await putRun(done);
    scope.onmessage!({ data: { ...start, fixFindingId: 'f1' } });
    await finished();
    const run = await getRun(start.runId);
    expect(run?.status).toBe('done');
    expect(run?.findings?.[0]?.fixUnavailable).toContain('invalid Gemini model id');
  });
});
