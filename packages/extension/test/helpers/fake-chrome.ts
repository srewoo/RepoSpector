import type { Area } from '../../src/vault.js';

export const EXTENSION_ID = 'abcdefghijklmnop';

export function fakeArea(): Area & { dump(): string } {
  const data = new Map<string, unknown>();
  return {
    async get(key: string) {
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(key: string) {
      data.delete(key);
    },
    dump: () => JSON.stringify([...data]),
  };
}

export type Listener = (message: unknown, sender: { id?: string; url?: string; tab?: unknown }, reply: (r: unknown) => void) => boolean | undefined;

export const extensionPage = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/sidepanel.html` };
export const contentScript = { id: EXTENSION_ID, url: 'https://github.com/o/r/pull/1', tab: { id: 7, active: true } };

/** A BroadcastChannel that records what was posted, with no open handles. */
export function fakeChannel(): { posted: unknown[]; Channel: new () => { postMessage(m: unknown): void; close(): void } } {
  const posted: unknown[] = [];
  return {
    posted,
    Channel: class {
      postMessage(m: unknown): void {
        posted.push(m);
      }
      close(): void {}
    },
  };
}
