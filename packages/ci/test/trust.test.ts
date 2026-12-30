import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkEnv, checksFile, checksFromFile, shellRun } from '../src/checks.js';
import type { CiConfig, ModelRef } from '../src/config.js';
import { resolveConfig } from '../src/config.js';
import { report, runCi } from '../src/run.js';

const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,3 @@\n a\n+const b = load();\n+use(b.value);\n';
const REVIEW = '[{"file":"src/a.ts","line":3,"claim":"b can be null, so b.value throws"}]';
const KEEP = '[{"index":0,"keep":true,"confidence":90,"impact":"high","reason":"load returns null on a miss"}]';
const REJECT = '[{"index":0,"keep":false,"confidence":10,"impact":"low","reason":"guarded"}]';

const config = (over: Partial<CiConfig> = {}): CiConfig => ({
  target: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 5 },
  apiBase: 'https://api.github.com',
  hostToken: 'host-token',
  review: { provider: 'anthropic', model: 'review-model', apiKey: 'model-key' },
  post: 'high',
  maxInline: 5,
  dryRun: true,
  checks: [],
  ...over,
});

/** A GitHub with one pull request. `files` maps "path@sha" to a file's text or an HTTP status. */
function fakeGitHub(files: Record<string, string | number> = {}): { impl: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = decodeURIComponent(String(input).replace('https://api.github.com/', ''));
    asked.push(path);
    const headers = new Headers(init?.headers);
    const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (path === 'repos/o/r/pulls/5' && headers.get('accept') === 'application/vnd.github.v3.diff') return new Response(DIFF);
    if (path === 'repos/o/r/pulls/5') return json({ head: { sha: 'headsha' }, base: { sha: 'basesha' }, title: 'Use the loader', body: '' });
    const file = /^repos\/o\/r\/contents\/(.+)\?ref=(.+)$/.exec(path);
    const found = file ? files[`${file[1]}@${file[2]}`] : undefined;
    if (typeof found === 'string') return new Response(found);
    if (typeof found === 'number') return json({ message: 'failed' }, found);
    return json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  return { impl, asked };
}

const models = (verify: string) => (ref: ModelRef) => ({
  id: ref.provider,
  model: ref.model,
  async complete(req: { prompt: string }) {
    const text = req.prompt.includes('<findings>') ? verify : req.prompt.includes('"overview"') ? '{"overview":"o","files":[],"focus":[]}' : REVIEW;
    return { text, model: ref.model, usage: { inputTokens: 1, outputTokens: 1 }, stop: 'end' as const, fallbackUsed: false };
  },
});

const rejected = (n: number): string => Array.from({ length: n }, () => JSON.stringify({ fingerprint: 'x', category: 'logic', severity: 'high', claim: 'b can be null, so b.value throws', file: 'src/a.ts', reaction: 'rejected', reason: 'no', at: '2026-01-01T00:00:00.000Z' })).join('\n');

describe('a pull request cannot steer its own review', () => {
  it('reads team feedback at the base commit, never at the head', async () => {
    const gh = fakeGitHub({ '.RepoSpector/feedback.jsonl@headsha': rejected(5) });
    const r = await runCi(config({ failOn: 'high' }), { fetchImpl: gh.impl, providerFor: models(KEEP), now: () => 1 });
    expect(gh.asked).toContain('repos/o/r/contents/.RepoSpector/feedback.jsonl?ref=basesha');
    expect(gh.asked.some((p) => p.includes('feedback.jsonl?ref=headsha'))).toBe(false);
    // The entries the pull request added at its head changed nothing: the finding still blocks.
    expect(r.run.findings?.[0]?.status).toBe('verified');
    expect(r.exitCode).toBe(2);
  });

  it('says so when the feedback could not be read, instead of treating it as none', async () => {
    const gh = fakeGitHub({ '.RepoSpector/feedback.jsonl@basesha': 500 });
    const r = await runCi(config(), { fetchImpl: gh.impl, providerFor: models(KEEP), now: () => 1 });
    expect(r.run.notes.join(' ')).toMatch(/Team feedback was not read/);
  });
});

describe('--fail-on does not pass a review that could not check', () => {
  it('exits 3 when the verifier reply is unreadable, and says why', async () => {
    const r = await runCi(config({ failOn: 'high' }), { fetchImpl: fakeGitHub().impl, providerFor: models('sorry, no'), now: () => 1 });
    expect(r.run.findings?.[0]?.status).toBe('unchecked');
    expect(r.exitCode).toBe(3);
    expect(r.incomplete).toEqual(['The verifier reply could not be read, so findings are shown unchecked.']);
    expect(report(r, config({ failOn: 'high' }))).toMatch(/exit 3\), because the review is incomplete/);
  });

  it('exits 0 for a complete review with nothing that bad, and without --fail-on never fails', async () => {
    const clear = await runCi(config({ failOn: 'high' }), { fetchImpl: fakeGitHub().impl, providerFor: models(REJECT), now: () => 1 });
    expect([clear.exitCode, clear.incomplete]).toEqual([0, []]);
    const noGate = await runCi(config(), { fetchImpl: fakeGitHub().impl, providerFor: models('sorry, no'), now: () => 1 });
    expect(noGate.exitCode).toBe(0);
  });
});

describe('checks in a step without secrets', () => {
  const result = { name: 'tsc', status: 'failed', summary: 'npx tsc', diagnostics: [{ source: 'tsc', file: 'src/a.ts', line: 3, level: 'error', message: 'TS18047' }] };

  it('writes the commit the checks ran on with their results', async () => {
    const file = await checksFile([{ name: 'tsc', command: 'x' }], '/repo', async () => ({ code: 1, output: '/repo/src/a.ts:3:5: error boom\n', timedOut: false }), async () => 'headsha');
    expect(file.head).toBe('headsha');
    expect(file.results[0]).toMatchObject({ name: 'tsc', status: 'failed' });
  });

  it('uses a results file made on the reviewed head', () => {
    expect(checksFromFile('c.json', 'headsha', () => JSON.stringify({ head: 'headsha', results: [result] })).results).toHaveLength(1);
  });

  it.each([
    ['made on another commit', JSON.stringify({ head: 'other00', results: [result] }), /made at other00, not the reviewed head headsha/],
    ['not JSON', 'oops', /could not be read/],
    ['the wrong shape', JSON.stringify({ head: 'headsha', results: [{ name: 'x' }] }), /not a checks file/],
    ['a path outside the repository', JSON.stringify({ head: 'headsha', results: [{ ...result, diagnostics: [{ ...result.diagnostics[0], file: '../../etc/passwd' }] }] }), /not a checks file/],
  ])('ignores a file that is %s, and says so', (_name, text, note) => {
    const got = checksFromFile('c.json', 'headsha', () => text);
    expect(got.results).toEqual([]);
    expect(got.note).toMatch(note);
  });

  it('reviews with the file instead of running commands in the process that holds the keys', async () => {
    let ran = 0;
    const cfg = resolveConfig({ GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k', REPOSPECTOR_CHECKS: 'tsc=npx tsc' }, { url: 'https://github.com/o/r/pull/5', checksFrom: 'c.json', dryRun: true }, { anthropic: 'm', openai: 'm', gemini: 'm' });
    expect(cfg.checks).toEqual([]);
    const r = await runCi(cfg, { fetchImpl: fakeGitHub().impl, providerFor: models(KEEP), now: () => 1, runCommand: async () => (ran++, { code: 0, output: '', timedOut: false }), readFile: () => JSON.stringify({ head: 'headsha', results: [result] }) });
    expect(ran).toBe(0);
    expect(r.run.findings?.find((f) => f.id === 'f1')?.corroboration?.source).toBe('tsc');
  });
});

describe('check commands', () => {
  it('get no cloud keys, auth sockets or runner command files', () => {
    const env = checkEnv({ PATH: '/bin', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', SSH_AUTH_SOCK: '/s', GITHUB_ENV: '/e', GITHUB_PATH: '/p', GITHUB_OUTPUT: '/o', GITHUB_STEP_SUMMARY: '/s', GCP_PRIVATE_KEY: 'k', OPENAI_APIKEY: 'x', GITHUB_SHA: 'abc', CI: 'true' });
    expect(env).toEqual({ PATH: '/bin', GITHUB_SHA: 'abc', CI: 'true' });
  });

  it('stops everything a timed-out command started, not only its shell', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ci-trust-'));
    const started = Date.now();
    // The shell starts a child that holds the output pipe open; before, the run waited for it to end.
    const r = await shellRun('(sleep 20; echo late) & wait', cwd, 500);
    expect(r.timedOut).toBe(true);
    expect(r.output).not.toContain('late');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);
});
