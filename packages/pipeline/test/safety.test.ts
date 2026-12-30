import { describe, expect, it } from 'vitest';
import { SUMMARY_PROMPT, type ReviewTarget } from '@repospector/core';
import { estimateReview, newRun, runReview, type EngineDeps, type PrExtras, type ReviewFinding, type RunRecord } from '../src/engine.js';
import { suggestFix } from '../src/fix.js';
import { ProviderError, type CompletionRequest, type CompletionResult, type ModelProvider } from '../src/model.js';

const target: ReviewTarget = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 5 };
const file = (path: string, body: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,3 @@\n a\n${body}`;
const DIFF = file('src/a.ts', '+b\n+c\n');

type Kind = 'summary' | 'verify' | 'rules' | 'issues' | 'context' | 'fix' | 'review';
const kindOf = (prompt: string): Kind =>
  prompt.startsWith(SUMMARY_PROMPT) ? 'summary' : prompt.includes('<findings>') ? 'verify' : prompt.includes('<rules>') ? 'rules' : prompt.includes('<issues>') ? 'issues' : prompt.includes('<definitions>') ? 'context' : prompt.includes('<finding>') ? 'fix' : 'review';

type Reply = string | Error | Partial<CompletionResult>;

/** Answers each kind of prompt from a table; an Error is thrown. Records the kinds asked, in order. */
function provider(replies: Partial<Record<Kind, Reply>>, model = 'm'): ModelProvider & { asked: Kind[]; prompts: string[] } {
  const asked: Kind[] = [];
  const prompts: string[] = [];
  return {
    id: 'anthropic',
    model,
    asked,
    prompts,
    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const kind = kindOf(req.prompt);
      asked.push(kind);
      prompts.push(req.prompt);
      const r = replies[kind] ?? (kind === 'summary' ? '{"overview":"o","files":[],"focus":[]}' : '[]');
      if (r instanceof Error) throw r;
      const base: CompletionResult = { text: '[]', model, usage: { inputTokens: 10, outputTokens: 1 }, stop: 'end', fallbackUsed: false };
      return typeof r === 'string' ? { ...base, text: r } : { ...base, ...r };
    },
  };
}

function deps(p: ModelProvider, over: Partial<EngineDeps> = {}): EngineDeps & { saved: RunRecord[] } {
  const saved: RunRecord[] = [];
  return { host: { info: async () => ({ headSha: 'h', title: 'T' }), diff: async () => DIFF }, provider: p, prices: null, feedback: [], save: async (r) => void saved.push(structuredClone(r)), now: () => 1, saved, ...over };
}

const extras = (): PrExtras => ({ rules: { text: '--- CLAUDE.md ---\nNever use var.', files: ['CLAUDE.md'] }, issues: [{ ref: '#12', title: 'Totals', body: 'Must include tax.' }], ticketKeys: [], checks: null });
const ONE = '[{"file":"src/a.ts","line":2,"claim":"plain"}]';
const KEEP = '[{"index":0,"keep":true,"confidence":90,"reason":"r"}]';

describe('secret files never reach a model', () => {
  it('leaves a committed .env out of every prompt and says so', async () => {
    const p = provider({ review: ONE, verify: KEEP });
    const run = await runReview(newRun('r', target, p, 1), deps(p, { host: { info: async () => ({ headSha: 'h', title: 'T' }), diff: async () => DIFF + file('.env', '+DB_PASSWORD=hunter2\n') } }));
    expect(run.status).toBe('done');
    expect(p.prompts.join('\n')).not.toContain('hunter2');
    expect(p.prompts.join('\n')).not.toContain('.env');
    expect(run.filesReviewed).toBe(1);
    expect(run.gaps).toEqual([expect.stringContaining('may hold secrets: .env')]);
    expect(run.notes).toContain(run.gaps?.[0]);
  });

  it('does not send a secret file to the model for a suggested fix', async () => {
    const p = provider({});
    const finding: ReviewFinding = { id: 'f1', file: 'config/.env.production', line: 1, claim: 'c', status: 'verified', fingerprint: 'fp', category: 'logic' };
    const done: RunRecord = { ...newRun('r', target, p, 1), status: 'done', headSha: 'h', findings: [finding] };
    let read = false;
    const out = await suggestFix(done, 'f1', { provider: p, fileAt: async () => ((read = true), 'SECRET=1'), save: async () => undefined });
    expect(read).toBe(false);
    expect(p.asked).toEqual([]);
    expect(out.findings?.[0]?.fixUnavailable).toMatch(/may hold secrets/);
  });
});

describe('a pass that did not run is never reported as done', () => {
  it('does not claim the team rules were checked when the rules pass failed, and still finishes', async () => {
    const p = provider({ review: ONE, verify: KEEP, rules: new ProviderError('rate_limit', 'slow down') });
    const run = await runReview(newRun('r', target, p, 1), deps(p, { extras: async () => extras() }));
    expect(run.status).toBe('done');
    expect(run.rulesReview).toBeUndefined();
    expect(run.notes).toContain('The team-rules check did not run (slow down).');
    expect(run.notes.some((n) => n.startsWith('Checked against the team rules'))).toBe(false);
    expect(run.notes.some((n) => n.startsWith('Checked against the linked issue'))).toBe(true);
  });

  it('does not claim it for an unreadable rules reply either', async () => {
    const p = provider({ review: ONE, verify: KEEP, rules: 'I cannot help with that.' });
    const run = await runReview(newRun('r', target, p, 1), deps(p, { extras: async () => extras() }));
    expect(run.notes.some((n) => n.startsWith('Checked against the team rules'))).toBe(false);
    expect(run.notes).toContain('The team-rules check reply could not be read, so that check is missing from this review.');
  });

  it('keeps the notes of the other passes when the review pass fails, and a retry runs what failed and clears its note', async () => {
    const failing = provider({ review: new ProviderError('server', 'boom'), rules: new ProviderError('rate_limit', 'slow down') });
    const d = deps(failing, { extras: async () => extras() });
    const first = await runReview(newRun('r', target, failing, 1), d);
    expect(first.status).toBe('failed');
    expect(first.notes).toContain('The team-rules check did not run (slow down).');
    expect(first.requirementsReview).toEqual([]);
    // Nothing writes to the record after the failure is stored.
    expect(d.saved.at(-1)?.status).toBe('failed');

    const working = provider({ review: ONE, verify: KEEP, rules: '[{"file":"src/a.ts","line":3,"claim":"breaks a rule"}]' });
    const second = await runReview(first, deps(working, { extras: async () => extras() }));
    expect(second.status).toBe('done');
    expect(working.asked.filter((k) => k === 'rules')).toHaveLength(1);
    expect(working.asked).not.toContain('issues');
    expect(second.notes.some((n) => n.includes('team-rules check did not run'))).toBe(false);
    expect(second.notes.some((n) => n.startsWith('Checked against the team rules'))).toBe(true);
  });

  it('goes on without the repository-context pass when its call fails', async () => {
    const p = provider({ review: ONE, verify: KEEP, context: new ProviderError('rate_limit', 'slow down') });
    const run = await runReview(newRun('r', target, p, 1), deps(p, { repoContext: async () => ({ text: 'def f(): pass', definitions: 1, indexedFiles: 3 }) }));
    expect(run.status).toBe('done');
    expect(run.findings).toHaveLength(1);
    expect(run.notes).toContain('The repository-context pass did not run (slow down); findings come from the plain review only.');
    expect(run.notes.some((n) => n.startsWith('Also reviewed with code from other files'))).toBe(false);
  });

  it('lists only the focused passes that ran', async () => {
    const p: ModelProvider & { asked: Kind[] } = provider({ verify: '[]' });
    const original = p.complete.bind(p);
    p.complete = async (req) => {
      if (req.prompt.startsWith('SEC')) throw new ProviderError('server', 'down');
      return original(req);
    };
    const run = await runReview(newRun('r', target, p, 1), deps(p, { focus: [{ area: 'security', instructions: 'SEC' }, { area: 'tests', instructions: 'TESTS' }] }));
    expect(run.status).toBe('done');
    expect(run.notes).toContain('Also reviewed by focused passes on: tests.');
    expect(run.notes).toContain('The security pass did not run (down).');
  });
});

describe('gaps', () => {
  it('records an unreadable verifier reply as a gap', async () => {
    const p = provider({ review: ONE, verify: 'no json here' });
    const run = await runReview(newRun('r', target, p, 1), deps(p));
    expect(run.findings?.[0]?.status).toBe('unchecked');
    expect(run.gaps).toEqual(['The verifier reply could not be read, so findings are shown unchecked.']);
  });

  it('has none for a complete review', async () => {
    const p = provider({ review: ONE, verify: KEEP });
    expect((await runReview(newRun('r', target, p, 1), deps(p))).gaps ?? []).toEqual([]);
  });
});

describe('resume', () => {
  const stopped = async (): Promise<RunRecord> => {
    const p = provider({ review: ONE, verify: new ProviderError('server', 'boom') }, 'model-a');
    const run = await runReview(newRun('r', target, p, 1), deps(p));
    expect(run.status).toBe('failed');
    expect(run.review).toHaveLength(1);
    return run;
  };

  it('reuses the review when the same model resumes', async () => {
    const p = provider({ review: '[]', verify: KEEP }, 'model-a');
    const run = await runReview(await stopped(), deps(p));
    expect(p.asked).toEqual(['verify']);
    expect(run.findings).toHaveLength(1);
  });

  it('reviews again when another model resumes, and says so', async () => {
    const p = provider({ review: '[]', verify: '[]' }, 'model-b');
    const run = await runReview(await stopped(), deps(p));
    expect(p.asked).toContain('review');
    expect(run.findings).toEqual([]);
    expect(run.model).toBe('model-b');
    expect(run.notes).toContain('The review model changed from model-a to model-b, so the review was done again from the start.');
  });

  it('does not put one verifier\'s verdicts on findings another model is asked to verify', async () => {
    const main = provider({ review: ONE }, 'model-a');
    const record: RunRecord = { ...(await stopped()), verdicts: [{ index: 0, keep: false, reason: 'old' }], verdictsKey: 'verifier-old|1|src/a.ts:2' };
    const verifier = provider({ verify: KEEP }, 'verifier-new');
    const run = await runReview(record, deps(main, { verifier: { provider: verifier, prices: null } }));
    expect(verifier.asked).toEqual(['verify']);
    expect(run.findings?.[0]?.status).toBe('verified');
    expect(run.verifiedBy).toBe('verifier-new');
  });
});

describe('what the model did is said', () => {
  it('notes a fallback model and a reply cut off at the output limit, once each', async () => {
    const p = provider({ review: { text: ONE, model: 'fallback-model', fallbackUsed: true }, verify: { text: KEEP, stop: 'max_tokens' }, summary: { text: '{"overview":"o","files":[],"focus":[]}', model: 'fallback-model', fallbackUsed: true } });
    const run = await runReview(newRun('r', target, p, 1), deps(p));
    expect(run.notes.filter((n) => n.includes('declined part of this review and fallback-model answered instead'))).toHaveLength(1);
    expect(run.notes.filter((n) => n.includes('was cut off at the output limit'))).toHaveLength(1);
  });
});

describe('suggested fix accounting', () => {
  const finding: ReviewFinding = { id: 'f1', file: 'src/a.ts', line: 2, claim: 'c', status: 'verified', fingerprint: 'fp', category: 'logic' };
  const FIX = '{"startLine":2,"endLine":2,"replacement":"B","explanation":"e"}';

  it('adds only this call at this model\'s price to what the review cost', async () => {
    const p = provider({ fix: FIX });
    const done: RunRecord = { ...newRun('r', target, p, 1), status: 'done', headSha: 'h', findings: [finding], usage: { inputTokens: 1_000_000, outputTokens: 0 }, costUsd: 5 };
    const out = await suggestFix(done, 'f1', { provider: p, prices: { model: 'm', inPerM: 100, outPerM: 0 }, fileAt: async () => 'a\nb\nc', save: async () => undefined });
    expect(out.usage).toEqual({ inputTokens: 1_000_010, outputTokens: 1 });
    expect(out.costUsd).toBeCloseTo(5 + (10 * 100) / 1e6, 9);
  });

  it('merges into the record as it is after the call, not as it was before', async () => {
    const p = provider({ fix: FIX });
    const done: RunRecord = { ...newRun('r', target, p, 1), status: 'done', headSha: 'h', findings: [finding] };
    const later: RunRecord = { ...done, posted: [{ at: 5, url: 'u', findingIds: ['f1'] }] };
    const out = await suggestFix(done, 'f1', { provider: p, fileAt: async () => 'a\nb\nc', save: async () => undefined, current: async () => later });
    expect(out.posted).toEqual(later.posted);
    expect(out.findings?.[0]?.fix?.replacement).toBe('B');
  });
});

describe('estimateReview', () => {
  const prices = { model: 'm', inPerM: 2, outPerM: 10 };
  it('counts every part of a diff that is reviewed in parts', () => {
    const one = estimateReview(300_000, prices);
    const four = estimateReview(1_200_000, prices);
    const capped = estimateReview(50_000_000, prices);
    expect(four?.lowUsd).toBeGreaterThan((one?.lowUsd ?? 0) * 2.5);
    expect(capped?.highUsd).toBe(estimateReview(2_400_000, prices)?.highUsd);
  });
});
