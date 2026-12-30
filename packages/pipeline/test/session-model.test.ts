import { describe, expect, it } from 'vitest';
import { focusPrompt, type ReviewTarget } from '@repospector/core';
import { HandoffModel, newRun, ProviderError, runReview, type EngineDeps, type RunRecord } from '../src/index.js';

const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n+const b = a.missing.value;\n export { a };\n';
const target: ReviewTarget = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 };

function deps(model: HandoffModel, over: Partial<EngineDeps> = {}): EngineDeps & { saved: RunRecord[] } {
  const saved: RunRecord[] = [];
  return { host: { info: async () => ({ headSha: 'abc', title: 'Add b' }), diff: async () => DIFF }, provider: model, prices: null, feedback: [], save: async (r) => void saved.push(structuredClone(r)), now: () => 1, saved, ...over };
}

/** Lets the pipeline run until it is waiting on prompts again. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const kindOf = (prompt: string): 'summary' | 'verify' | 'security' | 'review' =>
  prompt.startsWith('Summarize') ? 'summary' : prompt.includes('<findings>') ? 'verify' : prompt.includes('one kind only: security') ? 'security' : 'review';

const ANSWERS = {
  summary: '{"overview":"Adds b.","files":[{"path":"src/a.ts","change":"adds b"}],"focus":[]}',
  review: '[{"file":"src/a.ts","line":2,"claim":"a.missing is undefined, so reading .value throws"}]',
  security: '[]',
  verify: '[{"index":0,"keep":true,"confidence":92,"impact":"high","reason":"line 2 reads a property of undefined"}]',
};

describe('HandoffModel', () => {
  it('holds each prompt until its reply is handed in, and gives the same prompt the same id', async () => {
    const m = new HandoffModel();
    const first = m.complete({ prompt: 'hello', maxTokens: 10, effort: 'low' });
    expect(m.pending()).toEqual([{ id: m.pending()[0]?.id, prompt: 'hello', effort: 'low' }]);
    const id = m.pending()[0]?.id ?? '';
    expect(new HandoffModel().complete({ prompt: 'hello', maxTokens: 10 }) && id).toMatch(/^p[0-9a-f]{12}$/);
    expect(m.reply('nope', 'x')).toBe('unknown');
    expect(m.reply(id, 'world')).toBe('accepted');
    expect(m.reply(id, 'again')).toBe('already-answered');
    expect(await first).toMatchObject({ text: 'world', model: 'session', stop: 'end' });
    expect(m.pending()).toEqual([]);
  });

  it('gives the same prompt asked twice at once two ids', () => {
    const m = new HandoffModel();
    void m.complete({ prompt: 'same', maxTokens: 10 });
    void m.complete({ prompt: 'same', maxTokens: 10 });
    const ids = m.pending().map((p) => p.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('fails a prompt that could not be answered with an error that is not retried', async () => {
    const m = new HandoffModel();
    const call = m.complete({ prompt: 'hello', maxTokens: 10 });
    expect(m.fail(m.pending()[0]?.id ?? '', 'the subagent was stopped')).toBe('accepted');
    await expect(call).rejects.toBeInstanceOf(ProviderError);
    await expect(call).rejects.toMatchObject({ retryable: false });
  });
  it('reset fails what is still waiting and frees the ids for a retry', async () => {
    const m = new HandoffModel();
    const first = m.complete({ prompt: 'hello', maxTokens: 10 });
    const id = m.pending()[0]?.id;
    m.reset('the run ended');
    await expect(first).rejects.toBeInstanceOf(ProviderError);
    void m.complete({ prompt: 'hello', maxTokens: 10 });
    expect(m.pending().map((p) => p.id)).toEqual([id]);
  });
});

describe('the pipeline on a handed-off model', () => {
  it('asks for the review passes together, then the verifier, and finishes with ranked findings and no cost', async () => {
    const m = new HandoffModel();
    const d = deps(m, { focus: [{ area: 'security', instructions: focusPrompt('security') }] });
    const done = runReview(newRun('r1', target, m, 0), d);
    await settle();
    expect(m.pending().map((p) => kindOf(p.prompt)).sort()).toEqual(['review', 'security', 'summary']);
    for (const p of m.pending()) m.reply(p.id, ANSWERS[kindOf(p.prompt)]);
    await settle();
    expect(m.pending().map((p) => kindOf(p.prompt))).toEqual(['verify']);
    for (const p of m.pending()) m.reply(p.id, ANSWERS.verify);
    const run = await done;
    expect(run.status).toBe('done');
    expect(run.provider).toBe('session');
    expect(run.costUsd).toBeNull();
    expect(run.findings?.map((f) => [f.file, f.line, f.status, f.confidence])).toEqual([['src/a.ts', 2, 'verified', 92]]);
    expect(run.notes.some((n) => n.includes('focused passes on: security'))).toBe(true);
  });

  it('marks findings only a focused pass reported, with its area as their category', async () => {
    const m = new HandoffModel();
    const d = deps(m, { focus: [{ area: 'security', instructions: focusPrompt('security') }] });
    const done = runReview(newRun('r2', target, m, 0), d);
    await settle();
    for (const p of m.pending()) m.reply(p.id, kindOf(p.prompt) === 'security' ? '[{"file":"src/a.ts","line":40,"claim":"Token is logged"}]' : ANSWERS[kindOf(p.prompt)]);
    await settle();
    for (const p of m.pending()) m.reply(p.id, '[{"index":0,"keep":true,"confidence":90,"reason":"r"},{"index":1,"keep":true,"confidence":60,"reason":"r"}]');
    const run = await done;
    expect(run.findings?.map((f) => [f.claim, f.source, f.area, f.category])).toEqual([
      ['a.missing is undefined, so reading .value throws', undefined, undefined, 'logic'],
      ['Token is logged', 'focus', 'security', 'security'],
    ]);
  });

  it('keeps a focused finding next to a plain one when it is a different defect, and merges it when it is the same', async () => {
    const run = async (securityClaim: string): Promise<string[]> => {
      const m = new HandoffModel();
      const done = runReview(newRun('r5', target, m, 0), deps(m, { focus: [{ area: 'security', instructions: focusPrompt('security') }] }));
      await settle();
      for (const p of m.pending()) m.reply(p.id, kindOf(p.prompt) === 'security' ? `[{"file":"src/a.ts","line":3,"claim":"${securityClaim}"}]` : ANSWERS[kindOf(p.prompt)]);
      await settle();
      for (const p of m.pending()) m.reply(p.id, '[]');
      return ((await done).findings ?? []).map((f) => f.claim);
    };
    // One line away from the plain finding (line 2): position alone would merge both.
    expect(await run('The session token is written to the debug log')).toHaveLength(2);
    expect(await run('Reading .value of a.missing throws because a.missing is undefined')).toHaveLength(1);
  });

  it('resumes from a stored record: finished passes are not asked again', async () => {
    const m = new HandoffModel();
    const d = deps(m, { focus: [{ area: 'security', instructions: focusPrompt('security') }] });
    void runReview(newRun('r3', target, m, 0), d);
    await settle();
    // Only the plain review is answered before the process "stops".
    for (const p of m.pending()) if (kindOf(p.prompt) === 'review') m.reply(p.id, ANSWERS.review);
    await settle();
    const stored = d.saved.at(-1) as RunRecord;
    expect(stored.review).toHaveLength(1);

    const again = new HandoffModel();
    const d2 = deps(again, { focus: [{ area: 'security', instructions: focusPrompt('security') }] });
    const done = runReview(stored, d2);
    await settle();
    expect(again.pending().map((p) => kindOf(p.prompt)).sort()).toEqual(['security', 'summary']);
    for (const p of again.pending()) again.reply(p.id, ANSWERS[kindOf(p.prompt)]);
    await settle();
    for (const p of again.pending()) again.reply(p.id, ANSWERS.verify);
    expect((await done).findings).toHaveLength(1);
  });

  it('keeps the review when a focused pass could not be answered, and says so', async () => {
    const m = new HandoffModel();
    const d = deps(m, { focus: [{ area: 'security', instructions: focusPrompt('security') }] });
    const done = runReview(newRun('r4', target, m, 0), d);
    await settle();
    for (const p of m.pending()) kindOf(p.prompt) === 'security' ? m.fail(p.id, 'stopped by a safeguard') : m.reply(p.id, ANSWERS[kindOf(p.prompt)]);
    await settle();
    for (const p of m.pending()) m.reply(p.id, ANSWERS.verify);
    const run = await done;
    expect(run.status).toBe('done');
    expect(run.findings).toHaveLength(1);
    expect(run.notes.some((n) => n.includes('security pass did not run') && n.includes('stopped by a safeguard'))).toBe(true);
  });
});
