import { changedSince, fetchClient, hostFor } from '@repospector/core';
import { createProvider } from '@repospector/providers';
import type { GraphJob, LocateReply } from '../graph/messages.js';
import { runReview, newRun } from '@repospector/pipeline';
import { prExtras } from '@repospector/pipeline';
import { suggestFix } from '@repospector/pipeline';
import { gatherRepoContext } from './repo-context.js';
import { recordFailure } from './failed-run.js';
import { StartMessageSchema, type StartMessage } from './messages.js';
import { getRun, latestDoneRunFor, loadFeedback, pruneRuns, putRun, RUN_CHANNEL } from './store.js';

/** Dedicated worker hosted by the offscreen document: runs reviews off the UI and the service worker. */
const channel = new BroadcastChannel(RUN_CHANNEL);
// The extension compiles with the DOM lib; this is the slice of the worker scope used here.
const scope = self as unknown as { onmessage: ((ev: MessageEvent) => void) | null; postMessage(message: unknown): void };

/** Indexing a large repository can take minutes; past this the review goes on with the diff only. */
const LOCATE_TIMEOUT_MS = 5 * 60_000;
const pending = new Map<string, (r: LocateReply) => void>();

/** Asks the offscreen document (which owns the graph worker) to locate definitions at the PR head. */
function locate(job: Omit<GraphJob, 'maxDownloadBytes'>): Promise<Extract<LocateReply, { type: 'located' }>> {
  const reqId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error('reading the repository took longer than 5 minutes'));
    }, LOCATE_TIMEOUT_MS);
    pending.set(reqId, (r) => {
      clearTimeout(timer);
      pending.delete(reqId);
      if (r.type === 'located') resolve(r);
      else reject(new Error(r.message));
    });
    scope.postMessage({ type: 'locate', reqId, job });
  });
}

const save = async (run: Parameters<typeof putRun>[0]): Promise<void> => {
  await putRun(run);
  channel.postMessage({ runId: run.id });
};

type Api = ReturnType<typeof fetchClient>;
type Host = ReturnType<typeof hostFor>;

/** What the review needs from the settings the panel sent. */
function reviewOptions(m: StartMessage, api: Api, host: Host) {
  return {
    ...(m.verifier ? { verifier: { provider: createProvider({ id: m.verifier.provider, apiKey: m.verifier.apiKey, model: m.verifier.model }), prices: m.verifier.prices } } : {}),
    // Loaded on demand (the ONNX runtime is large), only if the user turned it on.
    ...(m.semanticFeedback ? { meaning: async (texts: readonly string[]) => (await (await import('../embed/load.js')).loadMeaning())(texts) } : {}),
    ...(m.repoContext === false ? {} : { repoContext: (input: { diff: string; headSha: string }) => gatherRepoContext(input, { target: m.target, apiBase: m.apiBase, hostToken: m.hostToken, api, fileAt: (p, sha) => host.fileAt(p, sha), locate }) }),
    extras: (headSha: string) => prExtras(m.target, api, (p, sha) => host.fileAt(p, sha), headSha),
  };
}

/** A review (or a resume of one), or a suggested fix for one finding of a finished review. */
async function execute(m: StartMessage): Promise<void> {
  const provider = m.provider === 'ollama' ? createProvider({ id: 'ollama', model: m.model, ...(m.ollamaUrl ? { baseUrl: m.ollamaUrl } : {}) }) : createProvider({ id: m.provider, apiKey: m.apiKey ?? '', model: m.model });
  const api = fetchClient({ kind: m.target.kind, base: m.apiBase, token: m.hostToken });
  const host = hostFor(m.target, api);
  if (m.fixFindingId) {
    const run = await getRun(m.runId);
    if (run?.status === 'done') await suggestFix(run, m.fixFindingId, { provider, prices: m.prices, fileAt: (p, sha) => host.fileAt(p, sha), save, current: () => getRun(m.runId) });
    return;
  }
  const existing = await getRun(m.runId);
  const previous = m.fullReview ? undefined : await latestDoneRunFor(m.target, m.runId);
  const start = existing && existing.status !== 'done' ? existing : newRun(m.runId, m.target, provider, Date.now());
  await runReview(start, {
    host,
    provider,
    prices: m.prices,
    ...reviewOptions(m, api, host),
    feedback: await loadFeedback(),
    ...(previous?.headSha ? { previous: { headSha: previous.headSha, findings: (previous.findings ?? []).filter((f) => f.source !== 'ci') }, changedSince: (from: string, to: string) => changedSince(m.target, api, from, to) } : {}),
    now: () => Date.now(),
    save,
  });
}

/** Runs one job. Whatever goes wrong is saved for the panel to show, never only thrown. */
async function handle(m: StartMessage): Promise<void> {
  scope.postMessage({ type: 'started', runId: m.runId });
  try {
    await execute(m).catch((e: unknown) => recordFailure(m, e instanceof Error ? e.message : String(e), { getRun, save }));
    await pruneRuns();
  } catch (e) {
    console.error('[repospector] review job:', e); // storage itself failed: nothing can be recorded
  } finally {
    scope.postMessage({ type: 'finished', runId: m.runId });
  }
}

scope.onmessage = (ev: MessageEvent) => {
  const reply = ev.data as Partial<LocateReply> | undefined;
  if ((reply?.type === 'located' || reply?.type === 'locate-failed') && typeof reply.reqId === 'string') return void pending.get(reply.reqId)?.(reply as LocateReply);
  const parsed = StartMessageSchema.safeParse(ev.data);
  if (parsed.success) void handle(parsed.data);
};
