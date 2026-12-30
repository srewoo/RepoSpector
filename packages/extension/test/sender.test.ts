import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fromExtensionPage } from '../src/sender.js';
import { contentScript, extensionPage, EXTENSION_ID } from './helpers/fake-chrome.js';

beforeEach(() => vi.stubGlobal('chrome', { runtime: { id: EXTENSION_ID } }));

describe('fromExtensionPage', () => {
  it('accepts the side panel, the service worker and the options tab', () => {
    expect(fromExtensionPage(extensionPage)).toBe(true);
    expect(fromExtensionPage({ id: EXTENSION_ID })).toBe(true);
    expect(fromExtensionPage({ id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/options.html`, tab: { active: true } })).toBe(true);
  });
  it('refuses a content script and another extension', () => {
    expect(fromExtensionPage(contentScript)).toBe(false);
    expect(fromExtensionPage({ id: EXTENSION_ID, tab: { active: true } })).toBe(false);
    expect(fromExtensionPage({ ...extensionPage, id: 'other' })).toBe(false);
  });
});
