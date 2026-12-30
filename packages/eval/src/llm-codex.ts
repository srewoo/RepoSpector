import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCliClient, type LlmClient, type LlmOptions, type LlmReply } from './llm.js';

/** Prefix that routes a model id to the Codex CLI, e.g. `codex:gpt-5.6-terra`. */
export const CODEX_PREFIX = 'codex:';

export interface CodexUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * One call through the user's own Codex CLI login: read-only sandbox, their config (MCP servers, rules) not loaded,
 * nothing saved. Unlike `claude -p` with an empty system prompt, Codex keeps its own agent instructions.
 */
export function buildCodexArgs(model: string, effort: LlmOptions['effort']): string[] {
  return ['exec', '--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '-s', 'read-only', '-m', model, '-c', `model_reasoning_effort=${effort ?? 'medium'}`, '--json', '-'];
}

/** The last agent message and the summed token usage of a `codex exec --json` event stream. */
export function parseCodexOutput(stdout: string): { text: string; usage: CodexUsage } {
  let text: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: { type?: unknown; item?: { type?: unknown; text?: unknown }; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
    if (event.type === 'turn.completed') {
      inputTokens += typeof event.usage?.input_tokens === 'number' ? event.usage.input_tokens : 0;
      outputTokens += typeof event.usage?.output_tokens === 'number' ? event.usage.output_tokens : 0;
    }
  }
  if (text === undefined) throw new Error(`codex returned no agent message: ${stdout.slice(-300)}`);
  return { text, usage: { inputTokens, outputTokens } };
}

function runOnce(prompt: string, model: string, effort: LlmOptions['effort'], cwd: string, timeoutMs: number): Promise<{ text: string; usage: CodexUsage }> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', buildCodexArgs(model, effort), { stdio: ['pipe', 'pipe', 'pipe'], cwd });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(parseCodexOutput(out));
      } catch (e) {
        reject(code === 0 ? e : new Error(`codex exited ${code}: ${(err || out).slice(-300)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

/** Codex CLI client. Calls run in an empty folder, so the agent has nothing but the prompt to read. */
export class CodexCliClient implements LlmClient {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly cwd = mkdtempSync(join(tmpdir(), 'repospector-codex-'));
  /** Codex on a ChatGPT login reports tokens, not dollars. */
  readonly totalCostUsd = 0;
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;

  constructor(
    private readonly concurrency = 3,
    private readonly timeoutMs = 900_000,
    private readonly retries = 2,
  ) {}

  async complete(prompt: string, opts: LlmOptions): Promise<LlmReply> {
    if (opts.tools?.length || opts.mcpConfig) throw new Error('the Codex client runs without tools');
    while (this.active >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      let last: unknown;
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        try {
          const reply = await runOnce(prompt, opts.model.replace(CODEX_PREFIX, ''), opts.effort, this.cwd, this.timeoutMs);
          this.calls++;
          this.inputTokens += reply.usage.inputTokens;
          this.outputTokens += reply.usage.outputTokens;
          return { text: reply.text, costUsd: 0, turns: 1 };
        } catch (e) {
          last = e;
        }
      }
      throw last;
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  spendText(): string {
    return `${this.calls} Codex calls, ${this.inputTokens} input / ${this.outputTokens} output tokens (billed to the Codex login, not in dollars)`;
  }
}

export type EvalClient = (ClaudeCliClient | CodexCliClient) & { spendText(): string };

/** The client for a model id: `codex:<model>` goes to the Codex CLI, anything else to `claude -p`. */
export function clientFor(model: string, concurrency = 4): EvalClient {
  if (model.startsWith(CODEX_PREFIX)) return new CodexCliClient(Math.min(concurrency, 3));
  const claude = new ClaudeCliClient(concurrency);
  return Object.assign(claude, { spendText: () => `$${claude.totalCostUsd.toFixed(2)} list price over ${claude.calls} calls` });
}
