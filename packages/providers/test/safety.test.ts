import { describe, expect, it } from 'vitest';
import { createProvider, PRESETS, ProviderError } from '../src/index.js';
import { listModels } from '../src/models.js';

const REQ = { prompt: 'P', maxTokens: 100 };
const BAD_KEY = 'sk-SECRET\nsk-MORE';

function reply(status: number, json: unknown, headers: Record<string, string> = {}) {
  const seen: RequestInit[] = [];
  const impl = async (_url: unknown, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...headers } });
  };
  return { impl: impl as typeof fetch, seen };
}

function throwing(error: () => Error) {
  const state = { calls: 0 };
  const impl = async () => {
    state.calls++;
    throw error();
  };
  return { impl: impl as unknown as typeof fetch, state };
}

const failure = (p: Promise<unknown>): Promise<ProviderError> => p.then(() => Promise.reject(new Error('expected a failure')), (e: unknown) => e as ProviderError);
const make = (id: 'anthropic' | 'openai' | 'gemini', apiKey: string, fetchImpl: typeof fetch, maxRetries = 0) => createProvider({ id, apiKey, model: id === 'anthropic' ? 'claude-opus-5-5' : 'm', fetchImpl, maxRetries });

describe.each(['anthropic', 'openai', 'gemini'] as const)('%s key handling', (id) => {
  it('refuses a key with a line break before sending it, without quoting it', async () => {
    const f = reply(200, {});
    const err = await failure(make(id, BAD_KEY, f.impl).complete(REQ));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe('auth');
    expect(err.message).not.toContain('SECRET');
    expect(f.seen).toHaveLength(0);
    expect((await failure(listModels(id, { apiKey: BAD_KEY, fetchImpl: f.impl }))).kind).toBe('auth');
    expect(f.seen).toHaveLength(0);
  });

  it('scrubs the key from a thrown transport message', async () => {
    const f = throwing(() => new TypeError('Headers: "Bearer sk-SECRET" is invalid'));
    for (const p of [make(id, 'sk-SECRET', f.impl).complete(REQ), listModels(id, { apiKey: 'sk-SECRET', fetchImpl: f.impl })]) {
      expect((await failure(p)).message).not.toContain('sk-SECRET');
    }
  });

  it('does not follow redirects', async () => {
    const f = reply(400, { error: { message: 'no' } });
    await failure(make(id, 'k', f.impl).complete(REQ));
    expect(f.seen[0]?.redirect).toBe('error');
  });

  it('does not resend a request that timed out', async () => {
    const f = throwing(() => new DOMException('The operation timed out.', 'TimeoutError'));
    const err = await failure(make(id, 'k', f.impl, 2).complete(REQ));
    expect(err).toMatchObject({ kind: 'network', retryable: false });
    expect(f.state.calls).toBe(1);
  });

  it('stops waiting as soon as the request is cancelled', async () => {
    const f = reply(503, { error: { message: 'busy' } });
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('user cancelled')), 20);
    const started = Date.now();
    await expect(make(id, 'k', f.impl, 3).complete({ ...REQ, signal: stop.signal })).rejects.toThrow('user cancelled');
    expect(Date.now() - started).toBeLessThan(900);
    expect(f.seen).toHaveLength(1);
  });

  it('fails at once with the real wait when the provider asks for more than a minute', async () => {
    const f = reply(429, { error: { message: 'quota' } }, { 'retry-after': '3600' });
    const err = await failure(make(id, 'k', f.impl, 3).complete(REQ));
    expect(err).toMatchObject({ kind: 'rate_limit', retryAfterMs: 3_600_000 });
    expect(f.seen).toHaveLength(1);
  });
});

describe('response body', () => {
  it('treats a broken body as a retryable network error', async () => {
    const impl = (async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }), { status: 200 })) as typeof fetch;
    expect(await failure(make('openai', 'k', impl).complete(REQ))).toMatchObject({ kind: 'network', retryable: true });
  });

  it('keeps the status error when an error body cannot be read', async () => {
    const impl = (async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }), { status: 401 })) as typeof fetch;
    expect((await failure(make('gemini', 'k', impl).complete(REQ))).kind).toBe('auth');
  });

  it.each([null, 'text', 3])('reports a reply that is not an object (%s) as a server error', async (json) => {
    expect((await failure(make('openai', 'k', reply(200, json).impl).complete(REQ))).kind).toBe('server');
  });

  it('reports a reply that is not JSON as a server error', async () => {
    const impl = (async () => new Response('<html>', { status: 200 })) as typeof fetch;
    expect((await failure(make('gemini', 'k', impl).complete(REQ))).kind).toBe('server');
  });
});

describe('OpenAI reply status', () => {
  it('turns a failed reply into a server error with the provider message, key removed', async () => {
    const f = reply(200, { status: 'failed', error: { code: 'server_error', message: 'model crashed for sk-SECRET' }, output: [] });
    const err = await failure(make('openai', 'sk-SECRET', f.impl).complete(REQ));
    expect(err).toMatchObject({ kind: 'server', message: 'OpenAI: the response failed: model crashed for [key]' });
  });

  it.each([['content_filter', 'refusal'], ['something_new', 'other']])('maps incomplete (%s) to %s', async (reason, stop) => {
    const f = reply(200, { status: 'incomplete', incomplete_details: { reason }, output: [] });
    expect((await make('openai', 'k', f.impl).complete(REQ)).stop).toBe(stop);
  });

  it('does not call a cancelled reply finished', async () => {
    expect((await make('openai', 'k', reply(200, { status: 'cancelled', output: [] }).impl).complete(REQ)).stop).toBe('other');
  });
});

describe('Anthropic error mapping', () => {
  const body = { type: 'error', error: { type: 'x', message: 'no sk-SECRET' } };
  it.each([[400, 'bad_request'], [403, 'auth'], [408, 'server'], [409, 'server'], [429, 'rate_limit'], [500, 'server'], [529, 'server']])('maps %i to %s', async (status, kind) => {
    const err = await failure(make('anthropic', 'sk-SECRET', reply(status, body).impl).complete(REQ));
    expect(err.kind).toBe(kind);
    expect(err.message).not.toContain('sk-SECRET');
  });

  it('keeps Retry-After on a rate limit', async () => {
    const err = await failure(make('anthropic', 'k', reply(429, body, { 'retry-after': '7' }).impl).complete(REQ));
    expect(err.retryAfterMs).toBe(7_000);
  });

  it('maps a dropped connection to a retryable network error', async () => {
    const f = throwing(() => new TypeError('fetch failed'));
    expect(await failure(make('anthropic', 'k', f.impl).complete(REQ))).toMatchObject({ kind: 'network', retryable: true });
  });
});

describe('listModels', () => {
  it('pages, keeps safe ids once and labels them', async () => {
    let page = 0;
    const impl = (async () => new Response(JSON.stringify(page++ === 0 ? { data: [{ id: 'a', display_name: 'A' }, { id: '../x' }], has_more: true, last_id: 'a' } : { data: [{ id: 'a' }, { id: 'b' }] }))) as typeof fetch;
    expect(await listModels('anthropic', { apiKey: 'k', fetchImpl: impl })).toEqual([{ id: 'a', label: 'A' }, { id: 'b', label: 'b' }]);
  });

  it('asks for a key and removes it from what the provider said', async () => {
    expect((await failure(listModels('openai'))).kind).toBe('auth');
    const err = await failure(listModels('openai', { apiKey: 'sk-SECRET', fetchImpl: reply(401, { error: { message: 'bad sk-SECRET' } }).impl }));
    expect(err.message).toContain('bad [key]');
    expect(err.message).not.toContain('sk-SECRET');
  });
});

describe('Gemini best preset price', () => {
  it('is the listed rate from 2026-11-30 on', () => {
    expect(PRESETS.gemini.best).toMatchObject({ inPerM: 4, outPerM: 20 });
  });
});
