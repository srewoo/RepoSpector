import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HandoffModel, newRun, type ModelProvider } from '@repospector/pipeline';
import { sharedFeedback, type FeedbackLog } from '../feedback.js';
import type { GitRepo } from '../git.js';
import type { ReviewPlan } from '../plan.js';
import type { RunStore, StoredRun } from '../store.js';
import { engineDeps } from './deps.js';
import { RunFiles } from './persist.js';
import { restoreRun, storedPlan } from './restore.js';
import { clientSamples, SamplingModel } from './sampling.js';
import { ReviewSession, type McpRecord, type McpTarget } from './session.js';

export interface SessionsDeps {
  readonly server: McpServer;
  readonly cacheDir: string;
  readonly store: RunStore;
  readonly repo: GitRepo | undefined;
  readonly modelTransport: 'handoff' | 'sampling' | undefined;
  feedbackFor(plan: Pick<ReviewPlan, 'remote'>): FeedbackLog;
}

/** Creates, stores and restores the reviews that run on the shared pipeline. */
export class Sessions {
  private readonly files: RunFiles;

  constructor(private readonly d: SessionsDeps) {
    this.files = new RunFiles(d.cacheDir);
  }

  /** The session's model: MCP sampling when asked for and offered by the client, else prompts handed to the agent's subagents. */
  private model(): ModelProvider {
    return this.d.modelTransport === 'sampling' && clientSamples(this.d.server) ? new SamplingModel(this.d.server) : new HandoffModel();
  }

  /** A review of this run; `stored` is the record of a run begun by an earlier server process. */
  create(runId: string, entry: StoredRun, stored?: McpRecord): ReviewSession {
    const model = this.model();
    const root = this.d.repo?.root ?? '';
    const target: McpTarget = entry.plan.remote ? { kind: 'remote', url: entry.plan.remote.url } : { kind: 'local', root };
    return new ReviewSession(
      stored ?? newRun<McpTarget>(runId, target, model, Date.now()),
      model,
      // Team filter: local reactions plus the repo's shared file at the reviewed revision. Demotes, never drops.
      async (onSave) => engineDeps(entry, [...this.d.feedbackFor(entry.plan).read(), ...(await sharedFeedback(entry.plan.source))], model, onSave),
      () => this.persist(entry),
    );
  }

  /** Writes the run to disk so it survives a restart. Nothing is written before its review has started. */
  persist(entry: StoredRun): void {
    const record = entry.session?.record;
    if (!record) return;
    this.files.save({ version: 1, record, plan: storedPlan(entry.plan, record.status === 'done'), issues: entry.issues, checks: entry.checks?.results, carried: entry.carried, historyKey: entry.historyKey });
  }

  /** A run stored by an earlier server process: its review resumes from the passes already finished. */
  restore(runId: string): StoredRun | undefined {
    const file = this.files.load(runId);
    const base = file && restoreRun(file, this.d.repo);
    if (!file || !base) return undefined;
    const entry: StoredRun = { ...base };
    entry.session = this.create(runId, entry, file.record);
    this.d.store.add(entry);
    return entry;
  }
}
