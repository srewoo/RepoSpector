import { scrub } from './secret.js';
import { ProviderError } from './types.js';

/** The request may already have been processed (and billed), so it is not sent again by itself. */
export class RequestTimeoutError extends ProviderError {
  constructor(message: string) {
    super('network', message);
  }

  override get retryable(): boolean {
    return false;
  }
}

/** Waiting for the reply ran out. A connect timeout is not one of these: nothing was sent. */
const TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

export function isTimeout(e: unknown): boolean {
  const err = e as { name?: string; cause?: { code?: string } } | undefined;
  return err?.name === 'TimeoutError' || TIMEOUT_CODES.has(err?.cause?.code ?? '');
}

/** A failure below HTTP (no reply, or a reply cut off), classified for the retry. */
export function transportError(e: unknown, message: (reason: string) => string, secret: string | undefined): ProviderError {
  const text = message(scrub((e as Error).message, secret));
  return isTimeout(e) ? new RequestTimeoutError(text) : new ProviderError('network', text);
}

/** The provider's own error text from an error body, if any, with the key removed and the length capped. */
export function errorDetail(body: string, secret: string | undefined, cap: number): string {
  let text = body;
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown } | string };
    text = String(typeof j.error === 'string' ? j.error : (j.error?.message ?? body));
  } catch {
    /* not JSON: keep the raw text */
  }
  return scrub(text, secret).replace(/\s+/g, ' ').trim().slice(0, cap);
}
