import { button, el } from './dom.js';

const KEY = 'repoContextPass';

/** Off unless the user turned it on: the second pass about doubles a review's cost, and its gain is unproven. */
export async function repoContextOn(): Promise<boolean> {
  return (await chrome.storage.local.get(KEY))[KEY] === true;
}

/**
 * Settings section (Advanced) for the second review pass that reads code from other files. Opt-in:
 * measured on benchmark pull requests it raised the number of findings and the cost, and no gain in
 * real defects found could be shown (PLAN.md 2026-11-24).
 */
export async function renderRepoContext(root: HTMLElement, say: (t: string) => void): Promise<void> {
  const on = await repoContextOn();
  const intro = el('p', {
    className: 'muted',
    textContent:
      'A review reads the diff. With this on, it also downloads the repository, finds the functions and classes the change calls, and reviews the change a second time with that code, to catch wrong arguments, ignored return values and similar mistakes in how the change uses existing code. It makes a review cost up to about twice as much. On our benchmark pull requests it reported more findings, and we could not show that it found more real defects.',
  });
  const state = el('p', { textContent: on ? 'On: each review reads the repository and runs the second pass.' : 'Off: each review reads the diff only.' });
  const set = (value: boolean, message: string) => (): void => {
    void chrome.storage.local.set({ [KEY]: value }).then(() => {
      say(message);
      void renderRepoContext(root, say);
    });
  };
  const toggle = on ? button('Turn off', set(false, 'Reviews now read the diff only.')) : button('Turn on', set(true, 'Reviews now also read code from other files.'));
  root.replaceChildren(intro, state, el('div', { className: 'actions' }, toggle));
}
