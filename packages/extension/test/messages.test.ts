import { describe, expect, it } from 'vitest';
import { GraphStartSchema } from '../src/graph/messages.js';
import { StartMessageSchema } from '../src/pipeline/messages.js';

const start = { type: 'review:start', runId: 'run-00000001', target: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', number: 1 }, apiBase: 'https://api.github.com', provider: 'anthropic', model: 'claude-x', apiKey: 'k', prices: null };
const ok = (over: Record<string, unknown>) => StartMessageSchema.safeParse({ ...start, ...over }).success;

describe('StartMessageSchema', () => {
  it('accepts a review request and a fix request', () => {
    expect(ok({})).toBe(true);
    expect(ok({ fixFindingId: 'f12', fullReview: true, repoContext: false })).toBe(true);
  });
  it('refuses unknown fields, bad ids, non-https API bases, remote Ollama and unknown providers', () => {
    expect(ok({ extra: 1 })).toBe(false);
    expect(ok({ runId: '../x' })).toBe(false);
    expect(ok({ apiBase: 'http://api.github.com' })).toBe(false);
    expect(ok({ apiBase: 'https://evil.example/path' })).toBe(false);
    expect(ok({ ollamaUrl: 'http://example.com:11434' })).toBe(false);
    expect(ok({ provider: 'other' })).toBe(false);
    expect(ok({ model: 'a/../b' })).toBe(false);
  });
  it('the graph request refuses unknown fields', () => {
    expect(GraphStartSchema.safeParse({ type: 'graph:build', nope: true }).success).toBe(false);
  });
});
