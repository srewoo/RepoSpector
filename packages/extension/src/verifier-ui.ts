import { button, el } from './dom.js';
import { hasProviderKey } from './key-entry.js';
import { cachedCatalog, entryText } from './model-catalog.js';
import { modelIdProblem, providerOrigins, VERIFIER_KEY, VerifierSettingsSchema, type VerifierSettings } from './model-settings.js';
import { loadModelSettings } from './model-ui.js';
import { PRESETS } from '@repospector/providers/presets';
import { statusLine } from './secret-ui.js';

type CloudId = VerifierSettings['provider'];
const NAME: Record<CloudId, string> = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google Gemini' };
const CLOUD = Object.keys(NAME) as CloudId[];
const NONE = '';

export async function savedVerifier(): Promise<VerifierSettings | null> {
  const parsed = VerifierSettingsSchema.safeParse((await chrome.storage.local.get(VERIFIER_KEY))[VERIFIER_KEY]);
  return parsed.success ? parsed.data : null;
}

/** Providers that can do the second check: a saved key, and not the provider that writes the review. */
export function secondProviders(reviewProvider: string, withKey: readonly CloudId[]): CloudId[] {
  return withKey.filter((id) => id !== reviewProvider);
}

/**
 * Settings section (Advanced): findings are checked by a model from a different provider than the
 * one that wrote them. Off by default; needs a saved key for that second provider.
 */
export async function renderVerifier(root: HTMLElement, say: (t: string) => void): Promise<void> {
  const [review, saved] = await Promise.all([loadModelSettings(), savedVerifier()]);
  const withKey = (await Promise.all(CLOUD.map(async (id) => ((await hasProviderKey(id)) ? id : null)))).filter((id) => id !== null);
  const options = secondProviders(review.provider, withKey);
  const intro = el('p', { className: 'muted', textContent: 'After the review, a second pass tries to disprove each finding. A model checking its own review tends to agree with it, so you can have a different provider\'s model do that check. It adds one call to that provider per review; the code under review is sent to it too.' });
  if (options.length === 0) {
    const how = el('p', { textContent: 'To use it, save an API key for a second provider: in step 1 choose that provider, check and save its key, then switch back to the provider you review with.' });
    root.replaceChildren(intro, how);
    return;
  }
  const provider = el('select', { id: 'verifier-provider', name: 'verifier-provider' });
  provider.append(el('option', { value: NONE, textContent: 'Off: the review model checks its own findings' }));
  for (const id of options) provider.append(el('option', { value: id, textContent: NAME[id] }));
  provider.value = saved && options.includes(saved.provider) ? saved.provider : NONE;
  const model = el('select', { id: 'verifier-model', name: 'verifier-model' });
  const modelLabel = el('label', { htmlFor: 'verifier-model', textContent: 'Model for the second check' });
  const status = statusLine('verifier-status');
  const fill = async (): Promise<void> => {
    const id = provider.value as CloudId | '';
    model.hidden = modelLabel.hidden = id === NONE;
    if (id === NONE) return;
    // The models this key can use when the list is known, else the provider's recommended ones.
    const catalog = await cachedCatalog(chrome.storage.local, id);
    const entries = catalog?.entries.map((e) => ({ id: e.id, text: entryText(e) })) ?? Object.values(PRESETS[id]).map((p) => ({ id: p.model, text: p.model }));
    model.replaceChildren(...entries.map((e) => el('option', { value: e.id, textContent: e.text })));
    const wanted = saved?.provider === id ? saved.model : PRESETS[id].balanced.model;
    if (entries.some((e) => e.id === wanted)) model.value = wanted;
  };
  provider.addEventListener('change', () => void fill());
  await fill();
  const save = button('Save second check', () => {
    const id = provider.value as CloudId | '';
    if (id === NONE) {
      void chrome.storage.local.remove(VERIFIER_KEY).then(() => (status.ok('Off: the review model checks its own findings.'), say('Second check turned off.')));
      return;
    }
    const parsed = VerifierSettingsSchema.safeParse({ provider: id, model: model.value });
    if (!parsed.success) return status.error('Choose a model for the second check.');
    const problem = modelIdProblem(id, parsed.data.model);
    if (problem) return status.error(`${problem}.`);
    // permissions.request must run in the click's user gesture, before any other await.
    chrome.permissions.request({ origins: providerOrigins(id) }).then(
      async (granted) => {
        if (!granted) return status.error(`Chrome permission for ${NAME[id]} was not granted, so nothing was saved.`);
        await chrome.storage.local.set({ [VERIFIER_KEY]: parsed.data });
        status.ok(`Saved: findings are checked by ${parsed.data.model} from ${NAME[id]}.`);
        say(`Second check saved: ${parsed.data.model} from ${NAME[id]}.`);
      },
      (e: unknown) => status.error((e as Error).message),
    );
  }, true);
  root.replaceChildren(intro, el('label', { htmlFor: 'verifier-provider', textContent: 'Provider for the second check' }), provider, modelLabel, model, el('div', { className: 'actions' }, save), status.node);
}
