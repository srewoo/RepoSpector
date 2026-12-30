import { ProviderError, type CompletionRequest, type CompletionResult, type ModelProvider } from './types.js';

export interface RetryOptions {
  /** Extra attempts after the first; default 3. */
  readonly retries?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

const BASE_MS = 2_000;
const MAX_WAIT_MS = 60_000;

/** A timer that is cleared when the request is cancelled. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Waits for the sleep, but rejects with the abort reason as soon as the request is cancelled. */
async function pause(sleeping: (signal?: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleeping(signal), aborted]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Retries rate-limit, server and network failures with exponential backoff and jitter, waiting as
 * long as the provider asked (Retry-After) when it said. Auth errors, bad requests, timeouts and a
 * wait longer than a minute fail at once, the last with the real retryAfterMs. A cancelled request
 * is not retried, and cancelling ends a wait.
 */
export function withRetry(provider: ModelProvider, opts: RetryOptions = {}): ModelProvider {
  const retries = opts.retries ?? 3;
  const sleep = opts.sleep ?? wait;
  const random = opts.random ?? Math.random;
  return {
    id: provider.id,
    model: provider.model,
    async complete(req: CompletionRequest): Promise<CompletionResult> {
      for (let attempt = 0; ; attempt++) {
        try {
          return await provider.complete(req);
        } catch (e) {
          if (!(e instanceof ProviderError) || !e.retryable || attempt >= retries || req.signal?.aborted) throw e;
          // Retrying sooner than asked only spends another attempt on the same refusal.
          if ((e.retryAfterMs ?? 0) > MAX_WAIT_MS) throw e;
          const backoff = BASE_MS * 2 ** attempt * (0.5 + random() / 2);
          const ms = Math.min(MAX_WAIT_MS, Math.max(backoff, e.retryAfterMs ?? 0));
          await pause((signal) => sleep(ms, signal), req.signal);
        }
      }
    },
  };
}

/** Milliseconds from a Retry-After header (seconds or an HTTP date); undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}
