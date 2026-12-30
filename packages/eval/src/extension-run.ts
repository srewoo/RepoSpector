import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { focusPrompt, isFocusArea } from '@repospector/core';
import { newRun, runReview, type RepoContext, type RunRecord } from '@repospector/pipeline';
import type { BaselineFinding } from './baseline.js';
import type { LlmClient } from './llm.js';
import { fetchPrDiff, type MartianCase } from './martian.js';
import { assertSameRun, sha, writeJson } from './run-files.js';

const run = promisify(execFile);

/**
 * Scores the extension's own pipeline (engine.ts: redaction, measured prompts, labelling verifier)
 * with the model reached through `claude -p` instead of the SDK. Same request shape as the extension
 * (no system prompt, effort high for review / medium for verify); no refusal fallback.
 */
function cliProvider(llm: LlmClient, model: string) {
  return {
    id: 'anthropic' as const,
    model,
    async complete(req: { prompt: string; maxTokens: number; effort?: 'low' | 'medium' | 'high' }) {
      const r = await llm.complete(req.prompt, { model, system: '', ...(req.effort ? { effort: req.effort } : {}) });
      return { text: r.text, model, usage: { inputTokens: 0, outputTokens: 0 }, stop: 'end' as const, fallbackUsed: false };
    },
  };
}

function ghHost(c: MartianCase, withDescription: boolean) {
  return {
    async info() {
      const { stdout } = await run('gh', ['api', `repos/${c.repo}/pulls/${c.number}`, '--jq', '{sha: .head.sha, title: .title, body: .body}'], { maxBuffer: 1024 * 1024 });
      const j = JSON.parse(stdout) as { sha: string; title: string; body: string | null };
      return { headSha: j.sha, title: j.title, ...(withDescription && j.body ? { description: j.body } : {}) };
    },
    diff: () => fetchPrDiff(c.repo, c.number),
  };
}

interface Entry {
  readonly findings: BaselineFinding[] | null;
  readonly truncated: boolean;
  readonly error?: string;
  readonly statuses?: string[];
}

type RepoContextFor = (c: MartianCase) => (input: { readonly diff: string; readonly headSha: string }) => Promise<RepoContext>;

/** Arms that are not the product default: a second model for the verifier, and focused passes beside the review. */
export interface PipelineArms {
  /** The verifier's model when it differs from the review model (for example review on Sonnet 5.6, rank on Sonnet 5.5). */
  readonly verifierModel?: string | undefined;
  /** Focused passes (security, concurrency, tests, duplication): the MCP server's standard and deep depths. */
  readonly focus?: readonly string[] | undefined;
}

/** <run>/predictions.json of one arm, from the stored run records. */
function writePredictions(dir: string, cases: readonly MartianCase[], done: Readonly<Record<string, RunRecord>>, keep: (status: string) => boolean, enough: (r: RunRecord, id: string) => boolean = () => true): void {
  const preds: Record<string, Entry> = {};
  for (const c of cases) {
    const r = done[c.id];
    preds[c.id] =
      r?.status === 'done'
        ? { findings: (r.findings ?? []).filter((f) => keep(f.status) && enough(r, f.id)).map((f) => ({ file: f.file, line: f.line, claim: f.claim })), truncated: r.notes.some((n) => n.startsWith('The diff is larger')), statuses: (r.findings ?? []).map((f) => f.status) }
        : { findings: null, truncated: false, error: r?.error?.message ?? 'not run' };
  }
  writeJson(join(dir, 'predictions.json'), preds);
}

/** Writes the manifest before any model call, refusing to resume a run that was made another way. */
function startRun(runDir: string, manifest: Readonly<Record<string, unknown>>, model: string): void {
  assertSameRun(runDir, manifest, {
    keys: ['reviewPromptSha', 'prDescription', 'reviewSamples', 'verifierModel', 'focus', 'reviewer', 'model'],
    defaults: { prDescription: false, reviewSamples: 1, verifierModel: model, focus: [] },
    cache: 'records.json',
  });
  writeJson(join(runDir, 'manifest.json'), manifest);
}

/** Writes <run>/all/predictions.json and <run>/verified/predictions.json; resumable per case. */
export async function runExtensionPipeline(cases: readonly MartianCase[], runDir: string, model: string, llm: LlmClient, repoContextFor?: RepoContextFor, reviewPrompt?: { readonly name: string; readonly text: string }, withDescription = false, samples = 1, arms: PipelineArms = {}): Promise<void> {
  const focus = (arms.focus ?? []).map((area) => {
    if (!isFocusArea(area)) throw new Error(`--focus: unknown area ${area}`);
    return { area, instructions: focusPrompt(area) };
  });
  const manifest = { reviewPrompt: reviewPrompt?.name ?? 'baseline', reviewPromptSha: sha(reviewPrompt?.text ?? ''), prDescription: withDescription, reviewSamples: samples, verifierModel: arms.verifierModel ?? model, focus: focus.map((f) => f.area), reviewer: repoContextFor ? 'extension engine with repository context via claude -p' : 'extension engine via claude -p', model, effort: { review: 'high', verify: 'medium' }, system: 'none', fallbacks: 'none (CLI)', cases: cases.map((c) => c.id) };
  const records = join(runDir, 'records.json');
  mkdirSync(join(runDir, 'all'), { recursive: true });
  mkdirSync(join(runDir, 'verified'), { recursive: true });
  if (samples > 1) mkdirSync(join(runDir, 'support2'), { recursive: true });
  startRun(runDir, manifest, model);
  const done: Record<string, RunRecord> = existsSync(records) ? (JSON.parse(readFileSync(records, 'utf8')) as Record<string, RunRecord>) : {};
  await Promise.all(
    cases.map(async (c) => {
      if (done[c.id]?.status === 'done') return;
      const [owner = '', repo = ''] = c.repo.split('/');
      const target = { kind: 'github' as const, host: 'github.com', owner, repo, number: c.number };
      const provider = cliProvider(llm, model);
      const result = await runReview(newRun(`case-${c.number}`, target, provider, Date.now()), { host: ghHost(c, withDescription), provider, prices: null, feedback: [], ...(repoContextFor ? { repoContext: repoContextFor(c) } : {}), ...(reviewPrompt ? { reviewPrompt: reviewPrompt.text } : {}), ...(samples > 1 ? { reviewSamples: samples } : {}), ...(arms.verifierModel ? { verifier: { provider: cliProvider(llm, arms.verifierModel), prices: null } } : {}), ...(focus.length ? { focus } : {}), save: async () => undefined, now: () => Date.now() });
      done[c.id] = result;
      writeJson(records, done);
      console.log(`${result.status === 'done' ? 'ok ' : 'ERR'} ${c.id} ${result.findings?.length ?? result.error?.message}${result.repoContext ? ` defs ${result.repoContext.definitions}/${result.repoContext.indexedFiles} files` : ''}`);
    }),
  );
  writePredictions(join(runDir, 'all'), cases, done, () => true);
  writePredictions(join(runDir, 'verified'), cases, done, (s) => s === 'verified');
  // D2: only plain-pass findings that at least 2 samples reported (ids are f<index+1> into the review list).
  if (samples > 1) writePredictions(join(runDir, 'support2'), cases, done, () => true, (r, id) => (r.reviewSupport?.[Number(id.slice(1)) - 1] ?? 0) >= 2);
}
