import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESETS } from '@repospector/providers/presets';
import { fakeArea } from './helpers/fake-chrome.js';
import { FakeElement, fakeDocument } from './helpers/fake-dom.js';

const local = fakeArea();
const request = vi.fn(async (_: { origins: string[] }) => true);
vi.stubGlobal('document', fakeDocument);
vi.stubGlobal('chrome', { storage: { local, session: fakeArea() }, permissions: { request } });

const { repoContextOn, renderRepoContext } = await import('../src/repo-context-ui.js');
const { savedVerifier, secondProviders, renderVerifier } = await import('../src/verifier-ui.js');
const { vault } = await import('../src/keys-ui.js');

const asRoot = (root: FakeElement): HTMLElement => root as unknown as HTMLElement;
const byId = (root: FakeElement, id: string): FakeElement => root.all().find((n) => n.id === id)!;
const click = (root: FakeElement, label: string): void => root.all().find((n) => n.tagName === 'button' && n.textContent === label)!.fire('click');

describe('repository context setting', () => {
  it('is off until turned on, and only a stored true counts as on', async () => {
    expect(await repoContextOn()).toBe(false);
    await local.set({ repoContextPass: 'yes' });
    expect(await repoContextOn()).toBe(false);
    await local.remove('repoContextPass');
  });

  it('turns on and off from the settings page, and redraws with the new state', async () => {
    const root = new FakeElement('div');
    const said: string[] = [];
    await renderRepoContext(asRoot(root), (t) => said.push(t));
    expect(root.text()).toContain('Off: each review reads the diff only.');
    click(root, 'Turn on');
    await vi.waitFor(() => expect(root.text()).toContain('On: each review reads the repository'));
    expect(await repoContextOn()).toBe(true);
    click(root, 'Turn off');
    await vi.waitFor(() => expect(root.text()).toContain('Off: each review reads the diff only.'));
    expect(await repoContextOn()).toBe(false);
    expect(said).toEqual(['Reviews now also read code from other files.', 'Reviews now read the diff only.']);
  });
});

describe('second check setting', () => {
  const said: string[] = [];
  const draw = async (): Promise<FakeElement> => {
    const root = new FakeElement('div');
    await renderVerifier(asRoot(root), (t) => said.push(t));
    return root;
  };

  beforeEach(async () => {
    said.length = 0;
    request.mockReset().mockResolvedValue(true);
    await local.remove('verifierModel');
    await vault.useSessionOnly();
    await vault.setSecret('provider:anthropic', 'test-key-a');
  });

  it('never offers the provider that writes the review', () => {
    expect(secondProviders('anthropic', ['anthropic', 'openai', 'gemini'])).toEqual(['openai', 'gemini']);
    expect(secondProviders('anthropic', ['anthropic'])).toEqual([]);
    expect(secondProviders('ollama', ['openai'])).toEqual(['openai']);
  });

  it('reads the saved verifier and ignores a malformed one', async () => {
    expect(await savedVerifier()).toBeNull();
    await local.set({ verifierModel: { provider: 'openai', model: '../../evil' } });
    expect(await savedVerifier()).toBeNull();
    await local.set({ verifierModel: { provider: 'openai', model: 'gpt-x' } });
    expect(await savedVerifier()).toEqual({ provider: 'openai', model: 'gpt-x' });
  });

  it('explains how to add a second provider when only the review provider has a key', async () => {
    const root = await draw();
    expect(root.text()).toContain('save an API key for a second provider');
    expect(root.all().some((n) => n.tagName === 'select')).toBe(false);
  });

  it('saves the chosen provider and model after asking for that origin only, then turns off', async () => {
    await vault.setSecret('provider:openai', 'test-key-o');
    const root = await draw();
    const provider = byId(root, 'verifier-provider');
    const model = byId(root, 'verifier-model');
    expect([provider.value, model.hidden]).toEqual(['', true]);
    provider.value = 'openai';
    provider.fire('change');
    await vi.waitFor(() => expect(model.value).toBe(PRESETS.openai.balanced.model));
    expect(model.hidden).toBe(false);
    click(root, 'Save second check');
    await vi.waitFor(() => expect(said).toHaveLength(1));
    expect(request).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
    expect(await savedVerifier()).toEqual({ provider: 'openai', model: PRESETS.openai.balanced.model });

    provider.value = '';
    click(root, 'Save second check');
    await vi.waitFor(() => expect(said).toContain('Second check turned off.'));
    expect(await savedVerifier()).toBeNull();
  });

  it('saves nothing when the permission is refused', async () => {
    await vault.setSecret('provider:openai', 'test-key-o');
    request.mockResolvedValue(false);
    const root = await draw();
    byId(root, 'verifier-provider').value = 'openai';
    byId(root, 'verifier-provider').fire('change');
    await vi.waitFor(() => expect(byId(root, 'verifier-model').value).not.toBe(''));
    click(root, 'Save second check');
    await vi.waitFor(() => expect(byId(root, 'verifier-status').textContent).toContain('OpenAI was not granted, so nothing was saved'));
    expect(await savedVerifier()).toBeNull();
  });
});
