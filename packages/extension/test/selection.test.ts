import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@repospector/pipeline';
import { concernsTarget } from '../src/broadcast.js';
import { FakeElement, fakeDocument } from './helpers/fake-dom.js';
import { fakeIndexedDB } from './helpers/fake-idb.js';

const target = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 } as const;
const finding = (id: string) => ({ id, file: 'a.ts', line: 1, claim: id, status: 'verified' as const, fingerprint: `fp-${id}`, category: 'logic' as const });
const run = (id: string): RunRecord => ({ id, target, provider: 'ollama', model: 'm', status: 'done', step: 'filter', startedAt: 1, updatedAt: 1, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, notes: [], findings: [finding('f1'), finding('f2')] });

beforeEach(() => {
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('indexedDB', fakeIndexedDB());
});

async function render(r: RunRecord): Promise<FakeElement[]> {
  const { results } = await import('../src/results-ui.js');
  const noop = () => undefined;
  const nodes = (await results({ run: r, target, apiBase: 'https://api.github.com', hostOrigin: 'https://github.com', hostToken: 't', again: noop, full: noop, askFix: async () => undefined })) as unknown as FakeElement[];
  return nodes.flatMap((n) => n.all());
}
const boxes = (nodes: FakeElement[]) => nodes.filter((n) => n.type === 'checkbox').map((n) => n.checked);

describe('finding selection', () => {
  it('survives a re-render of the same run, and another run starts from the defaults', async () => {
    const first = await render(run('run-sel-1'));
    expect(boxes(first)).toEqual([true, true]);
    const box = first.find((n) => n.id === 'pick-f1')!;
    box.checked = false;
    box.fire('change');
    const again = await render(run('run-sel-1'));
    expect(boxes(again)).toEqual([false, true]);
    expect(again.some((n) => n.textContent === 'Post 1 finding as a draft review')).toBe(true);
    expect(boxes(await render(run('run-sel-2')))).toEqual([true, true]);
  });
});

describe('concernsTarget', () => {
  const getRun = async (id: string) => (id === 'mine' ? run('mine') : id === 'other' ? { ...run('other'), target: { ...target, number: 2 } } : undefined);
  it("ignores another pull request's runs", async () => {
    expect(await concernsTarget({ runId: 'mine' }, target, getRun)).toBe(true);
    expect(await concernsTarget({ runId: 'other' }, target, getRun)).toBe(false);
  });
  it('re-renders when it cannot tell', async () => {
    expect(await concernsTarget({ runId: 'deleted' }, target, getRun)).toBe(true);
    expect(await concernsTarget({}, target, getRun)).toBe(true);
  });
});
