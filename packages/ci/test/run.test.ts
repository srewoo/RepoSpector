import { describe, expect, it } from 'vitest';
import type { CiConfig, ModelRef } from '../src/config.js';
import { chooseFindings, report, runCi } from '../src/run.js';

const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,3 @@\n a\n+const b = load();\n+use(b.value);\n';
const REVIEW = '[{"file":"src/a.ts","line":3,"claim":"b can be null, so b.value throws"},{"file":"src/a.ts","line":2,"claim":"load is slow"}]';
const VERIFY = '[{"index":0,"keep":true,"confidence":90,"impact":"high","reason":"load returns null on a miss"},{"index":1,"keep":false,"confidence":10,"impact":"low","reason":"not a defect"}]';

const config = (over: Partial<CiConfig> = {}): CiConfig => ({
  target: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 5 },
  apiBase: 'https://api.github.com',
  hostToken: 'host-token',
  review: { provider: 'anthropic', model: 'review-model', apiKey: 'model-key' },
  post: 'high',
  maxInline: 5,
  dryRun: false,
  checks: [],
  ...over,
});

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly auth: string | null;
}

/** A GitHub that knows one pull request; everything else is 404, as for a repository without rules or CI. */
function fakeGitHub(existingComments: readonly { body: string }[] = []): { impl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    sent.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: headers.get('authorization') });
    const path = url.replace('https://api.github.com/', '');
    const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (path === 'repos/o/r/pulls/5' && headers.get('accept') === 'application/vnd.github.v3.diff') return new Response(DIFF);
    if (path === 'repos/o/r/pulls/5') return json({ head: { sha: 'headsha' }, base: { sha: 'basesha' }, title: 'Use the loader', body: '' });
    if (path.startsWith('repos/o/r/pulls/5/comments')) return json(existingComments);
    if (path === 'repos/o/r/pulls/5/reviews?per_page=100') return json([]);
    if (path === 'repos/o/r/pulls/5/reviews' && init?.method === 'POST') return json({ html_url: 'https://github.com/o/r/pull/5#pullrequestreview-1' });
    return json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  return { impl, sent };
}

function models(seen: { ref: ModelRef; prompt: string }[] = [], verify = VERIFY) {
  return (ref: ModelRef) => ({
    id: ref.provider,
    model: ref.model,
    async complete(req: { prompt: string }) {
      seen.push({ ref, prompt: req.prompt });
      const text = req.prompt.includes('<findings>') ? verify : req.prompt.includes('"overview"') ? '{"overview":"Uses the loader.","files":[],"focus":[]}' : REVIEW;
      return { text, model: ref.model, usage: { inputTokens: 10, outputTokens: 10 }, stop: 'end' as const, fallbackUsed: false };
    },
  });
}

describe('runCi', () => {
  it('reviews the pull request and publishes only high-confidence verified findings as a comment-only review', async () => {
    const gh = fakeGitHub();
    const r = await runCi(config(), { fetchImpl: gh.impl, providerFor: models(), now: () => 1 });
    expect(r.run.findings?.map((f) => f.status)).toEqual(['verified', 'suspected']);
    expect(r.chosen).toEqual(['f1']);
    const post = gh.sent.find((s) => s.method === 'POST');
    expect(post?.url).toBe('https://api.github.com/repos/o/r/pulls/5/reviews');
    const body = post?.body as { event: string; commit_id: string; comments: { path: string; line: number; body: string }[] };
    expect(body.event).toBe('COMMENT'); // published, and never APPROVE or REQUEST_CHANGES
    expect(body.commit_id).toBe('headsha');
    expect(body.comments.map((c) => `${c.path}:${c.line}`)).toEqual(['src/a.ts:3']);
    expect(body.comments[0]?.body).toContain('b can be null');
    expect(r.posted?.posted).toBe(1);
    expect(r.exitCode).toBe(0);
  });

  it('sends the host token only to the git host and never a model key', async () => {
    const gh = fakeGitHub();
    await runCi(config(), { fetchImpl: gh.impl, providerFor: models(), now: () => 1 });
    expect(gh.sent.length).toBeGreaterThan(3);
    expect(gh.sent.every((s) => s.url.startsWith('https://api.github.com/') && s.auth === 'Bearer host-token')).toBe(true);
    expect(JSON.stringify(gh.sent)).not.toContain('model-key');
  });

  it('publishes nothing on a dry run', async () => {
    const gh = fakeGitHub();
    const r = await runCi(config({ dryRun: true }), { fetchImpl: gh.impl, providerFor: models(), now: () => 1 });
    expect(gh.sent.some((s) => s.method === 'POST')).toBe(false);
    expect(r.posted).toBeUndefined();
    expect(report(r, config({ dryRun: true }))).toContain('Dry run: nothing was published.');
  });

  it('does not post a finding that is already on the pull request', async () => {
    const first = fakeGitHub();
    await runCi(config(), { fetchImpl: first.impl, providerFor: models(), now: () => 1 });
    const earlier = (first.sent.find((s) => s.method === 'POST')?.body as { comments: { body: string }[] }).comments;
    const again = fakeGitHub(earlier);
    const r = await runCi(config(), { fetchImpl: again.impl, providerFor: models(), now: () => 2 });
    expect(again.sent.some((s) => s.method === 'POST')).toBe(false);
    expect(r.posted?.alreadyPosted).toEqual(['f1']);
  });

  it('uses the second model for the verifier only', async () => {
    const seen: { ref: ModelRef; prompt: string }[] = [];
    const gh = fakeGitHub();
    await runCi(config({ verifier: { provider: 'openai', model: 'check-model', apiKey: 'k2' }, dryRun: true }), { fetchImpl: gh.impl, providerFor: models(seen), now: () => 1 });
    const byModel = (m: string) => seen.filter((s) => s.ref.model === m);
    expect(byModel('check-model')).toHaveLength(1);
    expect(byModel('check-model')[0]?.prompt).toContain('<findings>');
    expect(byModel('review-model').some((s) => s.prompt.includes('<findings>'))).toBe(false);
  });

  it('exits 2 with --fail-on when a verified finding is at least that bad', async () => {
    const run = async (failOn: 'high' | 'medium') => (await runCi(config({ failOn, dryRun: true }), { fetchImpl: fakeGitHub().impl, providerFor: models(), now: () => 1 })).exitCode;
    expect(await run('high')).toBe(2);
    expect(await run('medium')).toBe(2);
  });

  it('fails loudly when the review cannot finish', async () => {
    const broken = () => ({ id: 'anthropic' as const, model: 'm', complete: async () => ({ text: 'not json', model: 'm', usage: { inputTokens: 0, outputTokens: 0 }, stop: 'end' as const, fallbackUsed: false }) });
    await expect(runCi(config(), { fetchImpl: fakeGitHub().impl, providerFor: broken, now: () => 1 })).rejects.toThrow(/could not be read/);
  });
});

describe('runCi with the repository\'s own checks', () => {
  const LOW = '[{"index":0,"keep":true,"confidence":75,"impact":"high","reason":"likely"},{"index":1,"keep":true,"confidence":80,"impact":"low","reason":"likely"}]';
  const VERY_LOW = '[{"index":0,"keep":true,"confidence":40,"impact":"high","reason":"unsure"},{"index":1,"keep":true,"confidence":30,"impact":"low","reason":"unsure"}]';
  const tsc = async () => ({ code: 2, output: 'src/a.ts(3,5): error TS18047: \'b\' is possibly \'null\'.\n', timedOut: false });
  const checks = [{ name: 'tsc', command: 'npx tsc --noEmit' }];

  it('publishes a finding scored 70+ where a check also reported a problem, and only that one', async () => {
    const gh = fakeGitHub();
    const seen: { ref: ModelRef; prompt: string }[] = [];
    const r = await runCi(config({ checks }), { fetchImpl: gh.impl, providerFor: models(seen, LOW), now: () => 1, cwd: '/repo', runCommand: tsc, headOf: async () => 'headsha' });
    const f1 = r.run.findings?.find((f) => f.id === 'f1');
    expect(f1?.corroboration).toEqual({ source: 'tsc', line: 3, message: "TS18047: 'b' is possibly 'null'." });
    expect(r.run.findings?.find((f) => f.id === 'f2')?.corroboration).toBeUndefined();
    expect(r.run.findings?.[0]?.id).toBe('f1');
    expect(r.chosen).toEqual(['f1']);
    expect(r.posted?.posted).toBe(1);
    expect(report(r, config({ checks }))).toContain('also flagged by tsc');
    // Tool output is matched in code and never sent to a model.
    expect(seen.some((x) => x.prompt.includes('TS18047'))).toBe(false);
  });

  it('does not publish a finding scored under 70 even where a check reported a problem, but still tags it', async () => {
    const r = await runCi(config({ checks }), { fetchImpl: fakeGitHub().impl, providerFor: models([], VERY_LOW), now: () => 1, cwd: '/repo', runCommand: tsc, headOf: async () => 'headsha' });
    expect(r.run.findings?.find((f) => f.id === 'f1')?.corroboration?.source).toBe('tsc');
    expect(r.chosen).toEqual([]);
  });

  it('publishes nothing for the same findings without a check', async () => {
    const r = await runCi(config(), { fetchImpl: fakeGitHub().impl, providerFor: models([], LOW), now: () => 1 });
    expect(r.chosen).toEqual([]);
  });

  it('does not run checks on a commit other than the reviewed head, and says so', async () => {
    let ran = 0;
    const r = await runCi(config({ checks }), { fetchImpl: fakeGitHub().impl, providerFor: models([], LOW), now: () => 1, cwd: '/repo', runCommand: async () => (ran++, tsc()), headOf: async () => 'mergecommit' });
    expect(ran).toBe(0);
    expect(r.chosen).toEqual([]);
    expect(r.run.notes.join(' ')).toMatch(/Checks were not run: this folder is at mergeco, not the reviewed head headsha/);
  });
});

describe('chooseFindings', () => {
  const f = (over: object) => ({ id: 'f1', file: 'a', line: 1, claim: 'c', status: 'verified' as const, fingerprint: 'x', category: 'logic' as const, ...over });

  it('leaves out suspected findings, CI\'s own problems and findings carried from an earlier review', () => {
    const all = [f({ id: 'a' }), f({ id: 'b', status: 'suspected' }), f({ id: 'c', source: 'ci', category: 'ci' }), f({ id: 'd', carried: true })];
    expect(chooseFindings(all, 'verified').map((x) => x.id)).toEqual(['a']);
    expect(chooseFindings(all, 'all').map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('by default publishes only verified findings the verifier scored 85 or more', () => {
    const all = [f({ id: 'hi', confidence: 85 }), f({ id: 'mid', confidence: 84 }), f({ id: 'unscored' }), f({ id: 'refuted', confidence: 95, status: 'suspected' })];
    expect(chooseFindings(all, 'high').map((x) => x.id)).toEqual(['hi']);
    expect(chooseFindings(all, 'verified').map((x) => x.id)).toEqual(['hi', 'mid', 'unscored']);
  });

  it('uses the cutoff of the model that scored the findings', () => {
    const all = [f({ id: 'a', confidence: 95 }), f({ id: 'b', confidence: 90 }), f({ id: 'c', confidence: 86 })];
    expect(chooseFindings(all, 'high', 'claude-sonnet-5-5').map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(chooseFindings(all, 'high', 'claude-sonnet-5-6').map((x) => x.id)).toEqual(['a']);
    expect(chooseFindings(all, 'high', 'unmeasured-model').map((x) => x.id)).toEqual(['a', 'b']);
  });
});
