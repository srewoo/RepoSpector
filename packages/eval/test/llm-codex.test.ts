import { describe, expect, it } from 'vitest';
import { buildCodexArgs, clientFor, CodexCliClient, parseCodexOutput } from '../src/llm-codex.js';
import { ClaudeCliClient } from '../src/llm.js';

describe('Codex CLI client', () => {
  it('runs read-only, without the user config, saving nothing, with the prompt on stdin', () => {
    const args = buildCodexArgs('gpt-x', 'high');
    expect(args).toEqual(expect.arrayContaining(['exec', '--ignore-user-config', '--ephemeral', '--json', '-']));
    expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', 'read-only']);
    expect(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2)).toEqual(['-m', 'gpt-x']);
    expect(args).toContain('model_reasoning_effort=high');
    expect(buildCodexArgs('gpt-x', undefined)).toContain('model_reasoning_effort=medium');
  });

  it('reads the last agent message and sums token usage', () => {
    const out = [
      '{"type":"thread.started","thread_id":"t"}',
      'not json',
      '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
      '{"type":"item.completed","item":{"type":"reasoning","text":"ignored"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"[1,2]"}}',
      '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
    ].join('\n');
    expect(parseCodexOutput(out)).toEqual({ text: '[1,2]', usage: { inputTokens: 15, outputTokens: 3 } });
  });

  it('fails loudly when there is no agent message', () => {
    expect(() => parseCodexOutput('{"type":"turn.failed","error":{"message":"usage limit"}}')).toThrow(/no agent message.*usage limit/s);
  });

  it('routes codex: model ids to Codex and the rest to claude', () => {
    expect(clientFor('codex:gpt-x')).toBeInstanceOf(CodexCliClient);
    const claude = clientFor('claude-sonnet-5-5');
    expect(claude).toBeInstanceOf(ClaudeCliClient);
    expect(claude.spendText()).toBe('$0.00 list price over 0 calls');
  });

  it('refuses tool use', async () => {
    await expect(new CodexCliClient().complete('x', { model: 'codex:gpt-x', tools: ['Read'] })).rejects.toThrow(/without tools/);
  });
});
