import { beforeEach, describe, expect, it, vi } from 'vitest';
import { contentScript, extensionPage, EXTENSION_ID, fakeChannel, type Listener } from './helpers/fake-chrome.js';
import { fakeIndexedDB } from './helpers/fake-idb.js';

class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  readonly posted: unknown[] = [];
  terminated = false;
  constructor(readonly url: string) {
    FakeWorker.made.push(this);
  }
  postMessage(m: unknown): void {
    this.posted.push(m);
  }
  terminate(): void {
    this.terminated = true;
  }
}

const start = { type: 'review:start', runId: 'run-00000001', target: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 }, apiBase: 'https://api.github.com', provider: 'ollama', model: 'm', prices: null };
const graph = { type: 'graph:build', runId: 'run-00000001', repo: 'github.com/o/r', sha: 'a'.repeat(40), archiveUrl: 'https://evil.example/x.tgz', findings: [] };

let listener: Listener;
const send = (message: unknown, sender: Parameters<Listener>[1] = extensionPage): unknown => {
  let reply: unknown;
  listener(message, sender, (r) => (reply = r));
  return reply;
};
const reviewWorkers = () => FakeWorker.made.filter((w) => w.url === 'worker.js');

beforeEach(async () => {
  vi.resetModules();
  FakeWorker.made = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('indexedDB', fakeIndexedDB());
  vi.stubGlobal('BroadcastChannel', fakeChannel().Channel);
  vi.stubGlobal('chrome', { runtime: { id: EXTENSION_ID, onMessage: { addListener: (l: Listener) => (listener = l) } } });
  await import('../src/pipeline/offscreen.js');
}, 60_000); // the first import is slow on a loaded machine

describe('offscreen document', () => {
  it('ignores privileged messages from a content script', () => {
    send(start, contentScript);
    send(graph, contentScript);
    expect(FakeWorker.made.flatMap((w) => w.posted)).toEqual([]);
    expect(send({ type: 'review:active' }, contentScript)).toBeUndefined();
  });

  it('a crashed worker frees its runs, marks them failed, and Resume starts a new worker', async () => {
    send(start);
    expect(send({ type: 'review:active' })).toEqual({ active: [start.runId] });
    reviewWorkers()[0]!.onerror!({ message: 'out of memory' });
    expect(send({ type: 'review:active' })).toEqual({ active: [] });
    expect(reviewWorkers()[0]!.terminated).toBe(true);
    const { getRun } = await import('../src/pipeline/store.js');
    await vi.waitFor(async () => expect((await getRun(start.runId))?.status).toBe('failed'));
    expect((await getRun(start.runId))?.error?.message).toContain('out of memory');
    send(start);
    expect(reviewWorkers()).toHaveLength(2);
    expect(reviewWorkers()[1]!.posted).toHaveLength(1);
  });
});
