import { describe, expect, it } from 'vitest';
import { retryAfterMs, withRetry } from '../src/retry.js';
import { ProviderError, type CompletionResult, type ModelProvider } from '../src/types.js';

const OK: CompletionResult = { text: 'ok', model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, stop: 'end', fallbackUsed: false };

function failing(errors: readonly ProviderError[]): ModelProvider & { calls: number } {
  const p = {
    id: 'openai' as const,
    model: 'm',
    calls: 0,
    async complete(): Promise<CompletionResult> {
      const e = errors[p.calls++];
      if (e) throw e;
      return OK;
    },
  };
  return p;
}

describe('withRetry', () => {
  it('retries rate limits and server errors with growing waits, then answers', async () => {
    const p = failing([new ProviderError('rate_limit', 'slow down'), new ProviderError('server', 'oops')]);
    const waits: number[] = [];
    const r = await withRetry(p, { sleep: async (ms) => void waits.push(ms), random: () => 1 }).complete({ prompt: 'x', maxTokens: 1 });
    expect(r.text).toBe('ok');
    expect(p.calls).toBe(3);
    expect(waits).toEqual([2_000, 4_000]);
  });

  it('waits as long as the provider asked, and gives up when that is over a minute', async () => {
    const p = failing([new ProviderError('rate_limit', 'slow down', 30_000), new ProviderError('rate_limit', 'come back later', 600_000)]);
    const waits: number[] = [];
    const run = withRetry(p, { sleep: async (ms) => void waits.push(ms), random: () => 0 }).complete({ prompt: 'x', maxTokens: 1 });
    await expect(run).rejects.toMatchObject({ kind: 'rate_limit', retryAfterMs: 600_000 });
    expect(waits).toEqual([30_000]);
    expect(p.calls).toBe(2);
  });

  it('rejects with the abort reason while waiting, even if the sleep ignores the signal', async () => {
    const p = failing([new ProviderError('server', 'oops')]);
    const stop = new AbortController();
    const run = withRetry(p, { sleep: () => new Promise<void>(() => undefined) }).complete({ prompt: 'x', maxTokens: 1, signal: stop.signal });
    setTimeout(() => stop.abort(new Error('cancelled')), 0);
    await expect(run).rejects.toThrow('cancelled');
    expect(p.calls).toBe(1);
  });

  it('does not retry a wrong key or a bad request', async () => {
    for (const kind of ['auth', 'bad_request'] as const) {
      const p = failing([new ProviderError(kind, 'no')]);
      await expect(withRetry(p, { sleep: async () => undefined }).complete({ prompt: 'x', maxTokens: 1 })).rejects.toThrow('no');
      expect(p.calls).toBe(1);
    }
  });

  it('gives up after the allowed retries with the last error', async () => {
    const p = failing(Array.from({ length: 9 }, (_, i) => new ProviderError('server', `fail ${i}`)));
    await expect(withRetry(p, { retries: 2, sleep: async () => undefined }).complete({ prompt: 'x', maxTokens: 1 })).rejects.toThrow('fail 2');
    expect(p.calls).toBe(3);
  });

  it('does not retry a cancelled request', async () => {
    const p = failing([new ProviderError('network', 'aborted')]);
    await expect(withRetry(p, { sleep: async () => undefined }).complete({ prompt: 'x', maxTokens: 1, signal: AbortSignal.abort() })).rejects.toThrow('aborted');
    expect(p.calls).toBe(1);
  });
});

describe('retryAfterMs', () => {
  it('reads seconds and HTTP dates, and ignores anything else', () => {
    expect(retryAfterMs('12')).toBe(12_000);
    expect(retryAfterMs('Wed, 21 Oct 2026 07:28:10 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))).toBe(10_000);
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(retryAfterMs('-5')).toBeUndefined();
  });
});
