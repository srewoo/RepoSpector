import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkEnv, checksAtHead, parseChecks, runChecks, shellRun } from '../src/checks.js';
import { ConfigError, resolveConfig } from '../src/config.js';

describe('parseChecks', () => {
  it('reads name=command entries from flags and lines, keeping = inside the command', () => {
    expect(parseChecks(['lint=npm run lint', 'tsc = npx tsc --noEmit\n\n test=FOO=1 npm test '])).toEqual([
      { name: 'lint', command: 'npm run lint' },
      { name: 'tsc', command: 'npx tsc --noEmit' },
      { name: 'test', command: 'FOO=1 npm test' },
    ]);
    expect(parseChecks(['', '  '])).toEqual([]);
  });

  it('refuses entries without a name or command, repeated names and too many checks', () => {
    expect(() => parseChecks(['npm run lint'])).toThrow(/must look like/);
    expect(() => parseChecks(['=npm test'])).toThrow(/must look like/);
    expect(() => parseChecks(['lint='])).toThrow(/must look like/);
    expect(() => parseChecks(['a;b=x'])).toThrow(/must look like/);
    expect(() => parseChecks(['a=x', 'a=y'])).toThrow(/different/);
    expect(() => parseChecks(Array.from({ length: 11 }, (_, i) => `c${i}=x`))).toThrow(/at most 10/);
  });

  it('reaches the configuration from --check and REPOSPECTOR_CHECKS, with a clear error', () => {
    const env = { GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k', REPOSPECTOR_CHECKS: 'tsc=npx tsc --noEmit' };
    const defaults = { anthropic: 'm', openai: 'm', gemini: 'm' };
    const c = resolveConfig(env, { url: 'https://github.com/o/r/pull/1', check: ['lint=npm run lint'] }, defaults);
    expect(c.checks.map((x) => x.name)).toEqual(['lint', 'tsc']);
    expect(resolveConfig({ GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k' }, { url: 'https://github.com/o/r/pull/1' }, defaults).checks).toEqual([]);
    expect(() => resolveConfig(env, { url: 'https://github.com/o/r/pull/1', check: ['bad'] }, defaults)).toThrow(ConfigError);
  });
});

describe('checkEnv', () => {
  it('passes the environment on without tokens, keys or RepoSpector settings', () => {
    const env = checkEnv({ PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'a', GITLAB_TOKEN: 'b', ANTHROPIC_API_KEY: 'c', OPENAI_API_KEY: 'd', NPM_TOKEN: 'e', MY_SECRET: 'f', DB_PASSWORD: 'g', REPOSPECTOR_HOST_TOKEN: 'h', REPOSPECTOR_MODEL: 'm', UNSET: undefined });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });
});

describe('runChecks', () => {
  it('turns exit codes into statuses and tool output into diagnostics with repository paths', async () => {
    const run = async (command: string) => (command === 'ok' ? { code: 0, output: '', timedOut: false } : { code: 1, output: '/repo/src/a.ts:3:5: error boom\n', timedOut: false });
    const got = await runChecks([{ name: 'fine', command: 'ok' }, { name: 'lint', command: 'bad' }], '/repo', run);
    expect(got.map((c) => [c.name, c.status, c.diagnostics.length])).toEqual([['fine', 'passed', 0], ['lint', 'failed', 1]]);
    expect(got[1]?.diagnostics[0]).toMatchObject({ source: 'lint', file: 'src/a.ts', line: 3, level: 'error', message: 'boom' });
  });

  it('reports a check that ran out of time as failed', async () => {
    const got = await runChecks([{ name: 'slow', command: 'x' }], '/repo', async () => ({ code: null, output: '', timedOut: true }), 5000);
    expect(got[0]).toMatchObject({ status: 'failed', summary: 'stopped after 5 s' });
  });

  it('runs a real command with the shell, without secrets in its environment, and stops one that hangs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ci-checks-'));
    process.env.REPOSPECTOR_TEST_TOKEN = 'leak';
    try {
      const r = await shellRun('echo "a.ts:2: error [$REPOSPECTOR_TEST_TOKEN]"; exit 3', cwd, 10_000);
      expect(r).toMatchObject({ code: 3, timedOut: false });
      expect(r.output).toContain('a.ts:2: error []');
      const slow = await shellRun('sleep 5', cwd, 200);
      expect(slow.timedOut).toBe(true);
    } finally {
      delete process.env.REPOSPECTOR_TEST_TOKEN;
    }
  });
});

describe('checksAtHead', () => {
  const checks = [{ name: 'lint', command: 'x' }];
  const run = async () => ({ code: 0, output: '', timedOut: false });

  it('runs nothing and gives no note when no checks are configured', async () => {
    expect(await checksAtHead([], 'h', '/repo', run, async () => 'other')).toEqual({ results: [] });
  });

  it('runs at the reviewed head, and explains itself otherwise', async () => {
    expect((await checksAtHead(checks, 'headsha', '/repo', run, async () => 'headsha')).results).toHaveLength(1);
    expect((await checksAtHead(checks, 'headsha', '/repo', run, async () => 'abcdef0123')).note).toMatch(/at abcdef0, not the reviewed head headsha/);
    const notGit = await checksAtHead(checks, 'headsha', '/repo', run, async () => {
      throw new Error('fatal: not a git repository\nmore');
    });
    expect(notGit).toEqual({ results: [], note: 'Checks were not run: this folder is not a git checkout (fatal: not a git repository).' });
  });
});
