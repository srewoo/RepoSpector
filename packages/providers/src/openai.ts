import { errorDetail } from './errors.js';
import { postJson } from './http.js';
import { cleanKey } from './secret.js';
import { ProviderError, type CompletionRequest, type CompletionResult, type ModelProvider } from './types.js';

interface ResponsesReply {
  model?: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string } | null;
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Why the reply ended. Only a completed reply (or one with no status) counts as finished. */
function stopOf(r: ResponsesReply, refused: boolean): CompletionResult['stop'] {
  if (refused) return 'refusal';
  if (r.status === 'incomplete') {
    const reason = r.incomplete_details?.reason;
    return reason === 'max_output_tokens' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'other';
  }
  return r.status === undefined || r.status === 'completed' ? 'end' : 'other';
}

/** OpenAI Responses API (POST /v1/responses). `store: false` so the review is not kept server-side for later turns. */
export class OpenAIProvider implements ModelProvider {
  readonly id = 'openai' as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const body = { model: this.model, ...(req.system ? { instructions: req.system } : {}), input: req.prompt, max_output_tokens: req.maxTokens, ...(req.effort ? { reasoning: { effort: req.effort } } : {}), store: false };
    const key = cleanKey(this.apiKey, 'OpenAI');
    const r = (await postJson({ fetchImpl: this.fetchImpl, label: 'OpenAI', url: 'https://api.openai.com/v1/responses', headers: { authorization: `Bearer ${key}` }, body, signal: req.signal, secret: key })) as ResponsesReply;
    if (r.status === 'failed') throw new ProviderError('server', `OpenAI: the response failed: ${errorDetail(JSON.stringify({ error: r.error ?? 'no reason given' }), key, 200)}`);
    const parts = (r.output ?? []).filter((o) => o.type === 'message').flatMap((o) => o.content ?? []);
    const refused = parts.some((p) => p.type === 'refusal');
    const text = parts.flatMap((p) => (p.type === 'output_text' && p.text ? [p.text] : [])).join('');
    return { text, model: r.model ?? this.model, usage: { inputTokens: r.usage?.input_tokens ?? 0, outputTokens: r.usage?.output_tokens ?? 0 }, stop: stopOf(r, refused), fallbackUsed: false };
  }
}
