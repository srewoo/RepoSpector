import { beforeAll, describe, expect, it, vi } from 'vitest';
import { contentScript, extensionPage, EXTENSION_ID, type Listener } from './helpers/fake-chrome.js';

const listeners: Listener[] = [];
const createDocument = vi.fn(async () => undefined);
// Recorded as plain data: the runner clears mock calls between the import and the test.
const accessLevels: unknown[] = [];

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    sidePanel: { setPanelBehavior: async () => undefined },
    runtime: { id: EXTENSION_ID, onInstalled: { addListener: () => undefined }, onMessage: { addListener: (l: Listener) => listeners.push(l) } },
    offscreen: { hasDocument: async () => false, createDocument },
    storage: { local: { setAccessLevel: async (o: unknown) => void accessLevels.push(o) } },
  });
  await import('../src/sw.js');
}, 60_000);

describe('service worker', () => {
  it('closes local storage to content scripts at start', () => {
    expect(accessLevels).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  });
  it('creates the offscreen document for extension pages only', async () => {
    expect(listeners[0]!({ type: 'offscreen:ensure' }, contentScript, () => undefined)).toBe(false);
    expect(createDocument).not.toHaveBeenCalled();
    await new Promise((resolve) => expect(listeners[0]!({ type: 'offscreen:ensure' }, extensionPage, resolve)).toBe(true));
    expect(createDocument).toHaveBeenCalledOnce();
  });
});
