import { ProviderError, type CompletionRequest, type CompletionResult, type Effort, type ModelProvider } from './model.js';

/** A prompt waiting for an answer from outside this process. */
export interface PendingPrompt {
  /** Stable for the same prompt text, so a prompt issued again after a restart keeps its id. */
  readonly id: string;
  readonly prompt: string;
  readonly effort: Effort | undefined;
}

export type ReplyOutcome = 'accepted' | 'already-answered' | 'unknown';

interface Waiting extends PendingPrompt {
  readonly resolve: (r: CompletionResult) => void;
  readonly reject: (e: Error) => void;
}

/** FNV-1a, 64 bits as two 32-bit halves: a short id for a prompt, not a security boundary. */
function shortHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ ((c << 5) | (a >>> 27)), 0x811c9dc5);
  }
  return ((a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')).slice(0, 12);
}

/**
 * A model that is not called from here: each prompt waits until someone hands in the answer. The MCP
 * server uses it so the pipeline runs on the model of the user's own session. The server holds no
 * key and calls no model; the agent runs each prompt in a fresh subagent and submits the reply.
 * Token counts are unknown (0), so a run on this model has no cost figure.
 */
export class HandoffModel implements ModelProvider {
  readonly id = 'session';
  private readonly waiting = new Map<string, Waiting>();
  private readonly answered = new Set<string>();
  private listeners: (() => void)[] = [];

  constructor(readonly model: string = 'session') {}

  complete(req: CompletionRequest): Promise<CompletionResult> {
    const base = `p${shortHash(req.prompt)}`;
    // The same prompt asked twice at once (review samples) needs two answers.
    let id = base;
    for (let n = 2; this.waiting.has(id) || this.answered.has(id); n++) id = `${base}-${n}`;
    return new Promise<CompletionResult>((resolve, reject) => {
      this.waiting.set(id, { id, prompt: req.prompt, effort: req.effort, resolve, reject });
      this.changed();
    });
  }

  pending(): PendingPrompt[] {
    return [...this.waiting.values()].map(({ id, prompt, effort }) => ({ id, prompt, effort }));
  }

  get(id: string): PendingPrompt | undefined {
    return this.pending().find((p) => p.id === id);
  }

  reply(id: string, text: string): ReplyOutcome {
    const w = this.take(id);
    if (!w) return this.answered.has(id) ? 'already-answered' : 'unknown';
    w.resolve({ text, model: this.model, usage: { inputTokens: 0, outputTokens: 0 }, stop: 'end', fallbackUsed: false });
    return 'accepted';
  }

  /** The prompt could not be answered (its subagent failed or was stopped). The pass that asked decides what that costs. */
  fail(id: string, reason: string): ReplyOutcome {
    const w = this.take(id);
    if (!w) return this.answered.has(id) ? 'already-answered' : 'unknown';
    w.reject(new ProviderError('bad_request', `the prompt was not answered: ${reason}`));
    return 'accepted';
  }

  /**
   * Ends a run's hold on this model: prompts still waiting fail (the passes that asked are over), and
   * ids are free again, so a retry of the same prompt is recognised as the same prompt.
   */
  reset(reason: string): void {
    for (const id of [...this.waiting.keys()]) this.fail(id, reason);
    this.answered.clear();
  }

  /** Resolves the next time a prompt is added or answered. */
  nextChange(): Promise<void> {
    return new Promise((resolve) => this.listeners.push(resolve));
  }

  private take(id: string): Waiting | undefined {
    const w = this.waiting.get(id);
    if (!w) return undefined;
    this.waiting.delete(id);
    this.answered.add(id);
    this.changed();
    return w;
  }

  private changed(): void {
    const all = this.listeners;
    this.listeners = [];
    for (const l of all) l();
  }
}
