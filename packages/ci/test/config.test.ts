import { describe, expect, it } from 'vitest';
import { apiBaseFor, ConfigError, resolveConfig, targetFromEnv } from '../src/config.js';

const DEFAULTS = { anthropic: 'claude-x', openai: 'gpt-x', gemini: 'gemini-x' };
const GH = { GITHUB_REPOSITORY: 'o/r', GITHUB_REF: 'refs/pull/12/merge', GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com', GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k' };

describe('targetFromEnv', () => {
  it('reads a GitHub Actions pull_request job', () => {
    expect(targetFromEnv(GH)).toEqual({ kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 12 });
  });

  it('reads a GitLab merge request pipeline', () => {
    expect(targetFromEnv({ CI_SERVER_URL: 'https://gitlab.example.com', CI_PROJECT_PATH: 'g/sub/p', CI_MERGE_REQUEST_IID: '7' })).toEqual({ kind: 'gitlab', host: 'gitlab.example.com', project: 'g/sub/p', iid: 7 });
  });

  it('prefers --url, and says what to do when there is no request', () => {
    expect(targetFromEnv(GH, 'https://github.com/a/b/pull/3')).toMatchObject({ owner: 'a', number: 3 });
    expect(() => targetFromEnv({ GITHUB_REPOSITORY: 'o/r', GITHUB_REF: 'refs/heads/main' })).toThrow(ConfigError);
  });
});

describe('apiBaseFor', () => {
  it('uses the public API, the Enterprise path, or GitLab v4', () => {
    expect(apiBaseFor({ kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 })).toBe('https://api.github.com');
    expect(apiBaseFor({ kind: 'github', host: 'ghe.example.com', owner: 'o', repo: 'r', number: 1 })).toBe('https://ghe.example.com/api/v3');
    expect(apiBaseFor({ kind: 'gitlab', host: 'gitlab.com', project: 'g/p', iid: 1 })).toBe('https://gitlab.com/api/v4');
  });

  it('does not take the job\'s API address for a --url on another host', () => {
    expect(apiBaseFor({ kind: 'github', host: 'ghe.example.com', owner: 'o', repo: 'r', number: 1 }, GH)).toBe('https://ghe.example.com/api/v3');
  });
});

describe('resolveConfig', () => {
  it('defaults: first provider with a key, its default model, high-confidence findings, 5 inline', () => {
    const c = resolveConfig(GH, {}, DEFAULTS);
    expect(c).toMatchObject({ apiBase: 'https://api.github.com', hostToken: 't', review: { provider: 'anthropic', model: 'claude-x', apiKey: 'k' }, post: 'high', maxInline: 5, dryRun: false });
    expect(c.verifier).toBeUndefined();
  });

  it('takes a second model for the verifier from another provider', () => {
    const c = resolveConfig({ ...GH, OPENAI_API_KEY: 'ok', REPOSPECTOR_VERIFIER_PROVIDER: 'openai', REPOSPECTOR_VERIFIER_MODEL: 'gpt-check' }, {}, DEFAULTS);
    expect(c.verifier).toEqual({ provider: 'openai', model: 'gpt-check', apiKey: 'ok' });
  });

  it('treats empty variables (unset CI inputs) as not given', () => {
    const c = resolveConfig({ ...GH, REPOSPECTOR_PROVIDER: '', REPOSPECTOR_MODEL: '', REPOSPECTOR_VERIFIER_PROVIDER: '', REPOSPECTOR_HOST_TOKEN: '', OPENAI_API_KEY: '' }, {}, DEFAULTS);
    expect(c).toMatchObject({ hostToken: 't', review: { provider: 'anthropic', model: 'claude-x' } });
    expect(c.verifier).toBeUndefined();
  });

  it('names the missing piece', () => {
    expect(() => resolveConfig({ ...GH, GITHUB_TOKEN: undefined }, {}, DEFAULTS)).toThrow(/GITHUB_TOKEN/);
    expect(() => resolveConfig({ ...GH, ANTHROPIC_API_KEY: undefined }, {}, DEFAULTS)).toThrow(/no model key/);
    expect(() => resolveConfig({ ...GH, REPOSPECTOR_PROVIDER: 'openai' }, {}, DEFAULTS)).toThrow(/OPENAI_API_KEY is not set/);
    expect(() => resolveConfig({ ...GH, REPOSPECTOR_VERIFIER_PROVIDER: 'gemini' }, {}, DEFAULTS)).toThrow(/GEMINI_API_KEY is not set/);
    expect(() => resolveConfig({ ...GH, REPOSPECTOR_PROVIDER: 'llama' }, {}, DEFAULTS)).toThrow(/must be one of/);
    expect(() => resolveConfig(GH, { post: 'everything' }, DEFAULTS)).toThrow(/--post/);
    expect(() => resolveConfig(GH, { maxInline: '-1' }, DEFAULTS)).toThrow(/--max-inline/);
    expect(() => resolveConfig(GH, { failOn: 'low' }, DEFAULTS)).toThrow(/--fail-on/);
    expect(() => resolveConfig({ ...GH, REPOSPECTOR_MODEL: 'bad model; rm' }, {}, DEFAULTS)).toThrow(/valid model id/);
  });
});
