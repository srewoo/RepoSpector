import { errorDetail, transportError } from './errors.js';
import { retryAfterMs } from './retry.js';
import { kindForStatus, ProviderError } from './types.js';

export interface PostOptions {
  readonly fetchImpl: typeof fetch;
  /** The provider's name, used in error messages. */
  readonly label: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal?: AbortSignal | undefined;
  /** Added to the message when the server could not be reached. */
  readonly hint?: string;
  /** The API key, removed from any error message. */
  readonly secret?: string;
}

async function send(o: PostOptions): Promise<Response> {
  try {
    return await o.fetchImpl(o.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...o.headers },
      body: JSON.stringify(o.body),
      credentials: 'omit',
      // The key is in a header: a redirect must not carry it somewhere else.
      redirect: 'error',
      signal: o.signal ?? AbortSignal.timeout(600_000),
    });
  } catch (e) {
    throw transportError(e, (reason) => `${o.label}: could not connect (${reason})${o.hint ? `. ${o.hint}` : ''}`, o.secret);
  }
}

/** An error status is reported even when its body cannot be read; a successful reply needs the body. */
async function readBody(res: Response, o: PostOptions): Promise<string> {
  try {
    return await res.text();
  } catch (e) {
    if (!res.ok) return '';
    throw transportError(e, (reason) => `${o.label}: the response was cut off (${reason})`, o.secret);
  }
}

/** POST JSON and parse a JSON object, mapping failures to ProviderError. Headers carry keys; messages never do. */
export async function postJson(o: PostOptions): Promise<object> {
  const res = await send(o);
  const text = await readBody(res, o);
  if (!res.ok) {
    throw new ProviderError(kindForStatus(res.status), `${o.label} ${res.status}: ${errorDetail(text, o.secret, 200)}`, retryAfterMs(res.headers.get('retry-after')));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProviderError('server', `${o.label}: response was not JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null) throw new ProviderError('server', `${o.label}: response was not a JSON object`);
  return parsed;
}
