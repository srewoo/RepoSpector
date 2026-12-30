import type { FeedbackEntry, MeaningMatch, ReviewTarget } from '@repospector/core';
import { estimateCost, ProviderError, type Effort, type ModelChoice, type ModelProvider } from './model.js';
import type { FocusPass, PrExtras, RepoContext, ReviewFinding, RunRecord } from './run-types.js';

/** A model and what it costs. Prices are null when unknown (custom model id, the MCP session's model). */
export interface Who {
  readonly provider: ModelProvider;
  readonly prices: ModelChoice | null;
}

/** Everything the pipeline needs from outside. Each product supplies its own: the model above all. */
export interface EngineDeps<T = ReviewTarget> {
  readonly host: { info(): Promise<{ headSha: string; title?: string; description?: string }>; diff(): Promise<string> };
  /**
   * Who answers the prompts. Extension and CI: a provider called with the user's key. MCP server:
   * the session's model (see session-model.ts).
   */
  readonly provider: ModelProvider;
  readonly prices: ModelChoice | null;
  /**
   * A second model for the verifier (ideally another provider): a model checking its own review
   * tends to agree with it. Default: the review model.
   */
  readonly verifier?: Who | undefined;
  readonly feedback: readonly FeedbackEntry[];
  /** Meaning-based feedback matching (opt-in): builds a matcher for these texts. Word overlap is always used too. */
  readonly meaning?: ((texts: readonly string[]) => Promise<MeaningMatch>) | undefined;
  /**
   * Repository context (default on): code, at the PR head, of what the diff calls, constructs or
   * extends. Throws an Error whose message says why it is unavailable; the review then uses the diff only.
   */
  readonly repoContext?: ((input: { readonly diff: string; readonly headSha: string }) => Promise<RepoContext>) | undefined;
  /** Rules at the PR base, linked issues and CI results. Throws → the review goes on without them. */
  readonly extras?: ((headSha: string) => Promise<PrExtras>) | undefined;
  /** The last finished review of this pull request, for a re-review of only what changed since. */
  readonly previous?: { readonly headSha: string; readonly findings: readonly ReviewFinding[] } | undefined;
  /** Paths changed between two commits, or null when that cannot be trusted (force-push): review it all. */
  readonly changedSince?: ((from: string, to: string) => Promise<string[] | null>) | undefined;
  /** Review-pass instructions; default RECALL_PROMPT (measured 2026-11-24, see PLAN.md). Eval arms pass others. */
  readonly reviewPrompt?: string | undefined;
  /** Review-pass samples merged by an aggregator call (eval arm, PLAN.md 2026-11-27); default 1. */
  readonly reviewSamples?: number | undefined;
  /** Focused passes beside the plain review (the MCP server's "deep" depth). Default none. Not measured. */
  readonly focus?: readonly FocusPass[] | undefined;
  readonly save: (run: RunRecord<T>) => Promise<void>;
  readonly now: () => number;
}

const MAX_TOKENS = 16_000;

/**
 * One run in progress: the record, and the only ways to change it. Passes run in parallel, so the
 * record is never copied across an await: every change is a merge into the current one.
 */
export class RunContext<T> {
  run: RunRecord<T>;
  /** Why CI results could not be read, for this invocation's notes (not stored). */
  checksError: string | undefined;

  constructor(
    input: RunRecord<T>,
    readonly d: EngineDeps<T>,
  ) {
    this.run = { ...input, status: 'running', error: undefined };
  }

  get main(): Who {
    return { provider: this.d.provider, prices: this.d.prices };
  }

  get verifier(): Who {
    return this.d.verifier ?? this.main;
  }

  set(patch: Partial<RunRecord<T>>): void {
    this.run = { ...this.run, ...patch };
  }

  note(...notes: readonly string[]): void {
    if (notes.length) this.set({ notes: [...this.run.notes, ...notes] });
  }

  /** A note that part of the change was not reviewed or not checked: shown like any note, and counted as a gap. */
  gap(...notes: readonly string[]): void {
    if (notes.length === 0) return;
    this.note(...notes);
    this.set({ gaps: [...(this.run.gaps ?? []), ...notes] });
  }

  noteOnce(note: string): void {
    if (!this.run.notes.includes(note)) this.note(note);
  }

  /** Stores the record, so a run that stops can resume from the data of the steps and passes already done. */
  async save(patch: Partial<RunRecord<T>> = {}): Promise<void> {
    this.run = { ...this.run, ...patch, updatedAt: this.d.now() };
    await this.d.save(this.run);
  }

  /** One model call. Adds its tokens and cost to the run; a refusal fails the call. */
  readonly call = async (prompt: string, effort: Effort, who: Who = this.main): Promise<string> => {
    const r = await who.provider.complete({ prompt, maxTokens: MAX_TOKENS, effort });
    const run = this.run;
    // Summed per call, since the verifier may be priced differently. Null (unknown) once any call's price is unknown.
    const before = run.usage.inputTokens + run.usage.outputTokens === 0 ? 0 : run.costUsd;
    const costUsd = before === null || !who.prices ? null : before + estimateCost(who.prices, r.usage.inputTokens, r.usage.outputTokens);
    const usage = { inputTokens: run.usage.inputTokens + r.usage.inputTokens, outputTokens: run.usage.outputTokens + r.usage.outputTokens };
    this.set({ usage, costUsd, modelsUsed: [...new Set([...(run.modelsUsed ?? []), r.model])] });
    if (r.stop === 'refusal') throw new ProviderError('bad_request', `${r.model} declined to review this change. Try another model in settings.`);
    // Said once per run, not left to be inferred from the model list.
    if (r.fallbackUsed) this.noteOnce(`${who.provider.model} declined part of this review and ${r.model} answered instead. The cost and the high-confidence cutoff shown are those of ${who.provider.model}.`);
    if (r.stop === 'max_tokens') this.noteOnce(`A reply from ${r.model} was cut off at the output limit of ${MAX_TOKENS} tokens, so it may be unreadable or missing findings. A smaller pull request, or a model with a larger output, avoids this.`);
    return r.text;
  };
}

/** A reply that could not be read as the format a step needs. The run fails and can be retried. */
export class ReplyError extends Error {}
