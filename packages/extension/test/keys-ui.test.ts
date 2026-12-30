import { describe, expect, it, vi } from 'vitest';
import { fakeArea } from './helpers/fake-chrome.js';
import { FakeElement, fakeDocument } from './helpers/fake-dom.js';

describe('locked key protection', () => {
  it('offers to erase the saved keys, behind a second click', async () => {
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('chrome', { storage: { local: fakeArea(), session: fakeArea() } });
    const { renderVault, vault } = await import('../src/keys-ui.js');
    await vault.setup('correct horse battery staple');
    await vault.lock();
    const root = new FakeElement('div');
    const said: string[] = [];
    await renderVault(root as unknown as HTMLElement, (t) => said.push(t), () => undefined);
    const forgot = root.all().find((n) => n.textContent === 'Forgot passphrase: erase saved keys')!;
    forgot.fire('click');
    expect(await vault.status()).toBe('locked');
    forgot.fire('click');
    await vi.waitFor(async () => expect(await vault.status()).toBe('none'));
    expect(said).toContain('All saved keys and tokens erased. Save them again to use a new passphrase.');
  }, 30_000);
});
