import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ProviderError, type CompletionRequest, type CompletionResult, type ModelProvider } from '@repospector/pipeline';

/** True when the connected client offers MCP sampling (it runs prompts on its own model for the server). */
export function clientSamples(server: McpServer): boolean {
  return server.server.getClientCapabilities()?.sampling !== undefined;
}

/**
 * The session's model through MCP sampling: the server sends the prompt, the client runs it on the
 * model the user chose (and may ask them first) and returns the text. No key is involved. Opt-in
 * (`--model-transport sampling`): not yet tried against a real client.
 */
export class SamplingModel implements ModelProvider {
  readonly id = 'session';
  model = 'session';

  constructor(private readonly server: McpServer) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    let res: Awaited<ReturnType<McpServer['server']['createMessage']>>;
    try {
      res = await this.server.server.createMessage({ messages: [{ role: 'user', content: { type: 'text', text: req.prompt } }], maxTokens: req.maxTokens }, { timeout: 15 * 60_000 });
    } catch (e) {
      throw new ProviderError('server', `the client did not answer the sampling request: ${(e as Error).message.slice(0, 200)}`);
    }
    const content = res.content;
    const text = !Array.isArray(content) && content.type === 'text' ? content.text : '';
    if (res.model) this.model = res.model;
    return { text, model: res.model || 'session', usage: { inputTokens: 0, outputTokens: 0 }, stop: res.stopReason === 'maxTokens' ? 'max_tokens' : 'end', fallbackUsed: false };
  }
}
