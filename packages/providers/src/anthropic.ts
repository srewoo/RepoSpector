import Anthropic from '@anthropic-ai/sdk';
import { isTimeout, RequestTimeoutError } from './errors.js';
import { retryAfterMs } from './retry.js';
import { cleanKey, scrub } from './secret.js';
import { kindForStatus, ProviderError, type CompletionRequest, type CompletionResult, type ModelProvider } from './types.js';

/** Models that support server-side refusal fallbacks (`fallbacks: "default"`). Haiku 5.5 does not. */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

/**
 * Claude through the official SDK. In the browser the key is the user's own and goes only to
 * api.anthropic.com, which is why dangerouslyAllowBrowser is set. Thinking is left at the model
 * default (adaptive); depth is set with effort. The SDK's own retries are off (it resends timed-out
 * requests); createProvider wraps this in withRetry.
 */
export class AnthropicProvider implements ModelProvider {
  readonly id = 'anthropic' as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  private client(apiKey: string): Anthropic {
    return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0, fetchOptions: { redirect: 'error' }, ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}) });
  }

  private async send(req: CompletionRequest) {
    const key = cleanKey(this.apiKey, 'Anthropic');
    const fallback = FALLBACK_MODELS.has(this.model);
    try {
      return await this.client(key).beta.messages.create(
        {
          model: this.model,
          max_tokens: req.maxTokens,
          ...(req.system ? { system: req.system } : {}),
          messages: [{ role: 'user', content: req.prompt }],
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
          ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        req.signal ? { signal: req.signal } : {},
      );
    } catch (e) {
      throw toProviderError(e, key);
    }
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const res = await this.send(req);
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const iterations = (res.usage as { iterations?: { type?: string }[] }).iterations ?? [];
    return {
      text,
      model: res.model,
      usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
      stop: res.stop_reason === 'end_turn' || res.stop_reason === 'stop_sequence' ? 'end' : res.stop_reason === 'max_tokens' ? 'max_tokens' : res.stop_reason === 'refusal' ? 'refusal' : 'other',
      fallbackUsed: iterations.some((i) => i.type === 'fallback_message'),
    };
  }
}

function statusError(e: InstanceType<typeof Anthropic.APIError>, key: string): ProviderError {
  const status = e.status ?? 0;
  if (status === 401 || status === 403) return new ProviderError('auth', `Anthropic: the API key was rejected (${status})`);
  const wait = retryAfterMs(e.headers?.get('retry-after') ?? null);
  if (status === 429) return new ProviderError('rate_limit', 'Anthropic: rate limited; try again shortly', wait);
  // 408 (request timed out on the way in) and 409 (lock timeout) were not processed: worth retrying.
  const kind = status === 408 || status === 409 ? 'server' : kindForStatus(status);
  return new ProviderError(kind, `Anthropic ${status}: ${scrub(String(e.message), key).slice(0, 200)}`, wait);
}

function toProviderError(e: unknown, key: string): ProviderError {
  if (e instanceof Anthropic.APIConnectionTimeoutError || isTimeout(e)) return new RequestTimeoutError('Anthropic: the request timed out');
  if (e instanceof Anthropic.APIConnectionError) return new ProviderError('network', 'Anthropic: could not connect');
  if (e instanceof Anthropic.APIError && e.status !== undefined) return statusError(e, key);
  const message = `Anthropic: ${scrub((e as Error).message, key)}`;
  // The SDK refusing to build the request: sending it again cannot help.
  const refused = e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError);
  return new ProviderError(refused ? 'bad_request' : 'network', message);
}
