import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BASELINE_PROMPT, CONTEXT_ADDENDUM, reviewBaseline } from './baseline.js';
import { prepareCheckout } from './checkout.js';
import { gatherContext } from './context.js';
import { CROSSFILE_PROMPT, reviewCrossFile } from './crossfile.js';
import { DEFINITIONS_ADDENDUM, gatherDefinitions, reviewWithDefinitions } from './definitions.js';
import { ClaudeCliClient } from './llm.js';
import { fetchPrDiff, type MartianCase } from './martian.js';
import { CACHE_DIR, type PredictionEntry, type Predictions } from './predictions.js';
import { assertSameRun, readJson, sha, writeJson } from './run-files.js';
import { reviewWithTools, TOOLS_ADDENDUM, writeContextConfig } from './tooluse.js';

export type ReviewMode = 'plain' | 'context' | 'crossfile' | 'definitions' | 'tool';

const MODES: Record<ReviewMode, { readonly reviewer: string; readonly prompt: string }> = {
  plain: { reviewer: 'baseline-single-pass', prompt: BASELINE_PROMPT },
  context: { reviewer: 'baseline+grep-context', prompt: BASELINE_PROMPT + CONTEXT_ADDENDUM },
  crossfile: { reviewer: 'cross-file-pass', prompt: CROSSFILE_PROMPT },
  definitions: { reviewer: 'baseline+callee-definitions', prompt: BASELINE_PROMPT + DEFINITIONS_ADDENDUM },
  tool: { reviewer: 'baseline+get_context-tool', prompt: BASELINE_PROMPT + TOOLS_ADDENDUM },
};

interface Job {
  readonly runDir: string;
  readonly model: string;
  readonly mode: ReviewMode;
  readonly llm: ClaudeCliClient;
}

const checkout = (c: MartianCase) => prepareCheckout({ cacheDir: CACHE_DIR, repo: c.repo, number: c.number });

function entryOf(r: { readonly findings: PredictionEntry['findings']; readonly truncated: boolean; readonly raw: string }, extra: Partial<PredictionEntry>): PredictionEntry {
  const base = { truncated: r.truncated, ...extra };
  return r.findings ? { findings: r.findings, ...base } : { findings: null, ...base, error: `unparseable reply: ${r.raw.slice(0, 200)}` };
}

/** The reviewer with the get_context tool over MCP. */
async function toolCase(c: MartianCase, diff: string, job: Job): Promise<Reviewed> {
  const co = await checkout(c);
  mkdirSync(join(job.runDir, 'mcp'), { recursive: true });
  const cfg = join(job.runDir, 'mcp', `${sha(c.id)}.json`);
  writeContextConfig(cfg, resolve(co.dir), co.headSha, resolve(CACHE_DIR, 'graph'));
  const r = await reviewWithTools(c.title, diff, job.llm, job.model, cfg);
  return { entry: entryOf(r, r.findings ? { turns: r.turns } : {}), note: ` turns ${r.turns}` };
}

/** What the reviewer is given besides the diff, and how much of it there is. */
async function extraContext(c: MartianCase, diff: string, mode: ReviewMode): Promise<{ text?: string; stats?: PredictionEntry['context'] }> {
  if (mode === 'plain') return {};
  const { dir } = await checkout(c);
  if (mode === 'definitions') {
    const d = await gatherDefinitions(diff, dir);
    return { text: d.text, stats: { symbols: d.names.length, hits: d.found.length, omitted: 0, tooCommon: d.ambiguous.length, chars: d.text.length } };
  }
  const g = await gatherContext(diff, dir);
  return { text: g.pack.text, stats: { symbols: g.symbols.length, hits: g.pack.hits.length, omitted: g.pack.omitted, tooCommon: g.tooCommon.length, chars: g.pack.text.length } };
}

/** A case's stored entry, and what to add to its progress line. */
interface Reviewed {
  readonly entry: PredictionEntry;
  readonly note: string;
}

async function reviewCase(c: MartianCase, job: Job): Promise<Reviewed> {
  const { mode, llm, model } = job;
  const diff = await fetchPrDiff(c.repo, c.number);
  if (mode === 'tool') return toolCase(c, diff, job);
  const { text, stats } = await extraContext(c, diff, mode);
  // No definitions found: the plain baseline prompt, so this pass equals the control pass on that PR.
  const r = mode === 'definitions' && text
    ? await reviewWithDefinitions(c.title, diff, text, llm, model)
    : mode === 'crossfile'
      ? { ...(await reviewCrossFile(c.title, diff, text ?? '', llm, model)), truncated: diff.length > 300_000 }
      : await reviewBaseline(c.title, diff, llm, model, mode === 'context' ? text : undefined);
  return { entry: entryOf(r, stats ? { context: stats } : {}), note: '' };
}

export async function runBaseline(cases: readonly MartianCase[], runDir: string, model: string, mode: ReviewMode): Promise<void> {
  mkdirSync(runDir, { recursive: true });
  const predPath = join(runDir, 'predictions.json');
  const preds: Predictions = existsSync(predPath) ? readJson(predPath) : {};
  const job: Job = { runDir, model, mode, llm: new ClaudeCliClient(4) };
  const manifest = { reviewer: MODES[mode].reviewer, model, promptSha: sha(MODES[mode].prompt), cases: cases.map((c) => c.id), startedAt: new Date().toISOString() };
  assertSameRun(runDir, manifest, { keys: ['promptSha', 'model'], cache: 'predictions.json' });
  writeJson(join(runDir, 'manifest.json'), manifest);
  await Promise.all(
    cases.map(async (c) => {
      if (preds[c.id]?.findings) return;
      let note = '';
      try {
        const reviewed = await reviewCase(c, job);
        preds[c.id] = reviewed.entry;
        note = reviewed.note;
      } catch (e) {
        preds[c.id] = { findings: null, truncated: false, error: (e as Error).message.slice(0, 300) };
      }
      writeJson(predPath, preds);
      console.log(`${preds[c.id]?.findings ? 'ok ' : 'ERR'} ${c.id} ${preds[c.id]?.findings?.length ?? preds[c.id]?.error}${note}`);
    }),
  );
  console.log(`model spend (list price): $${job.llm.totalCostUsd.toFixed(2)} over ${job.llm.calls} calls`);
}
