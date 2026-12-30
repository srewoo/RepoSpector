import { AnthropicProvider } from './anthropic.js';
import { GeminiProvider } from './gemini.js';
import { OllamaProvider } from './ollama.js';
import { OpenAIProvider } from './openai.js';
import { withRetry } from './retry.js';
import type { ModelProvider } from './types.js';

export { estimateCost, PRESETS, PRICES_AS_OF, type ModelChoice, type Preset } from './presets.js';
export { OLLAMA_URL } from './ollama.js';
export { ProviderError, type CompletionRequest, type CompletionResult, type Effort, type ModelProvider, type ProviderId } from './types.js';

export type ProviderConfig =
  | { readonly id: 'anthropic' | 'openai' | 'gemini'; readonly apiKey: string; readonly model: string; readonly fetchImpl?: typeof fetch; readonly maxRetries?: number }
  | { readonly id: 'ollama'; readonly model: string; readonly baseUrl?: string; readonly fetchImpl?: typeof fetch; readonly maxRetries?: number };

const retries = (n: number | undefined): { retries?: number } => (n === undefined ? {} : { retries: n });

/** Every provider is retried by withRetry, so backoff, cancellation and timeouts behave the same. */
export function createProvider(c: ProviderConfig): ModelProvider {
  switch (c.id) {
    case 'anthropic':
      return withRetry(new AnthropicProvider(c.apiKey, c.model, c.fetchImpl), { retries: c.maxRetries ?? 2 });
    case 'openai':
      return withRetry(new OpenAIProvider(c.apiKey, c.model, c.fetchImpl), retries(c.maxRetries));
    case 'gemini':
      return withRetry(new GeminiProvider(c.apiKey, c.model, c.fetchImpl), retries(c.maxRetries));
    case 'ollama':
      // One retry: a local model that failed is usually not running, and the error says how to start it.
      return withRetry(new OllamaProvider(c.model, c.fetchImpl, c.baseUrl), { retries: c.maxRetries ?? 1 });
  }
}
