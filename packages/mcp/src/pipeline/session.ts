import { HandoffModel, runReview, type EngineDeps, type ModelProvider, type PendingPrompt, type RunRecord } from '@repospector/pipeline';

/** What the MCP server reviews: a local clone, or a pull/merge request handed over by the agent. */
export type McpTarget = { readonly kind: 'local'; readonly root: string } | { readonly kind: 'remote'; readonly url: string };
export type McpRecord = RunRecord<McpTarget>;

export type SessionState = 'prompts' | 'running' | 'done' | 'failed';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * One review running in this server on the shared pipeline. The server calls no model: with the
 * handoff model each prompt waits for the agent's subagent to answer it; with a sampling model the
 * client's own model is asked through MCP sampling. Either way the model is the user's session's.
 */
export class ReviewSession {
  private work: Promise<void> | undefined;
  /** A failure is reported by one review_step before the next one retries it. */
  private failureShown = false;

  constructor(
    public record: McpRecord,
    readonly model: ModelProvider,
    private readonly deps: (onSave: (r: McpRecord) => Promise<void>) => Promise<EngineDeps<McpTarget>>,
    private readonly persist: (r: McpRecord) => void,
  ) {}

  /** Runs the pipeline from wherever the record is; a finished record is left alone. A failed one is shown once, then tried again. */
  start(): void {
    if (this.work || this.record.status === 'done') return;
    if (this.record.status === 'failed' && !this.failureShown) {
      this.failureShown = true;
      return;
    }
    this.failureShown = false;
    // Prompts left over from a run that failed are over; answers that arrived after the failure were still stored.
    if (this.model instanceof HandoffModel) this.model.reset('the review was started again');
    const onSave = async (r: McpRecord): Promise<void> => {
      this.record = r;
      this.persist(r);
    };
    this.work = this.deps(onSave)
      .then((deps) => runReview(this.record, deps))
      .then((r) => void (this.record = r))
      .catch((e: unknown) => {
        // runReview reports failures on the record; this is for a failure before it starts (reading feedback).
        this.record = { ...this.record, status: 'failed', error: { kind: 'unknown', message: (e as Error).message || 'the review could not start', retryable: true } };
      })
      .finally(() => void (this.work = undefined));
  }

  pending(): PendingPrompt[] {
    return this.model instanceof HandoffModel ? this.model.pending() : [];
  }

  state(): SessionState {
    if (this.record.status === 'done') return 'done';
    if (this.record.status === 'failed' && !this.work) return 'failed';
    return this.pending().length > 0 ? 'prompts' : 'running';
  }

  /**
   * Waits until the review needs answers, finishes or fails, or `maxWaitMs` passes. Then waits
   * `settleMs` more, so passes that run side by side have all asked before the prompts are listed.
   */
  async settle(maxWaitMs: number, settleMs: number): Promise<SessionState> {
    const deadline = Date.now() + maxWaitMs;
    while (this.work && this.pending().length === 0 && Date.now() < deadline) {
      const changed = this.model instanceof HandoffModel ? this.model.nextChange() : sleep(250);
      await Promise.race([this.work, changed, sleep(Math.max(0, deadline - Date.now()))]);
    }
    if (this.work && settleMs > 0) await sleep(settleMs);
    return this.state();
  }
}
