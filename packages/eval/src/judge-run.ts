import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { candidateText } from './baseline.js';
import { JUDGE_PROMPT, judgeReview, totalsOf, type ReviewJudgement } from './judge.js';
import { ClaudeCliClient } from './llm.js';
import type { MartianCase } from './martian.js';
import type { Predictions } from './predictions.js';
import { readJson, sha, writeJson } from './run-files.js';

export interface JudgeOptions {
  readonly judgeModel: string;
  readonly votes: number;
  /** Fail instead of leaving out cases that have no prediction. */
  readonly strict: boolean;
}

/** How many findings a run reports. Recall alone (the regression set) rewards reporting more, so show it. */
function volumeOf(cases: readonly MartianCase[], preds: Predictions): { total: number; meanPerCase: number } {
  const total = cases.reduce((n, c) => n + (preds[c.id]?.findings?.length ?? 0), 0);
  return { total, meanPerCase: cases.length ? total / cases.length : 0 };
}

async function judgeCases(cases: readonly MartianCase[], preds: Predictions, runDir: string, o: JudgeOptions, llm: ClaudeCliClient): Promise<Record<string, ReviewJudgement>> {
  const cachePath = join(runDir, '..', `judge-cache-${o.judgeModel}.json`);
  const cache = new Map<string, string>(existsSync(cachePath) ? Object.entries(readJson<Record<string, string>>(cachePath)) : []);
  const perCase: Record<string, ReviewJudgement> = {};
  await Promise.all(
    cases.map(async (c) => {
      const candidates = (preds[c.id]?.findings ?? []).map(candidateText);
      perCase[c.id] = await judgeReview(c.golden.map((g) => g.comment), candidates, llm, o.judgeModel, cache, o.votes);
      writeJson(cachePath, Object.fromEntries(cache));
    }),
  );
  return perCase;
}

export async function judgeRun(cases: readonly MartianCase[], runDir: string, o: JudgeOptions): Promise<number> {
  const preds = readJson<Predictions>(join(runDir, 'predictions.json'));
  const scored = cases.filter((c) => c.id in preds);
  const missing = cases.filter((c) => !(c.id in preds)).map((c) => c.id);
  const missingText = `${missing.length} case(s) have no prediction and were not scored: ${missing.join(', ')}`;
  if (o.strict && missing.length) return (console.error(`--strict: ${missingText}`), 1);
  const failed = scored.filter((c) => !preds[c.id]?.findings).map((c) => c.id);
  const llm = new ClaudeCliClient(4);
  const perCase = await judgeCases(scored, preds, runDir, o, llm);
  const rows = Object.values(perCase);
  const totals = totalsOf(rows);
  const volume = volumeOf(scored, preds);
  const judgeErrors = rows.reduce((n, r) => n + r.errors, 0);
  const report = { judgeModel: o.judgeModel, judgePromptSha: sha(JUDGE_PROMPT), votes: o.votes, cases: scored.length, missingCases: missing, reviewerFailures: failed, judgeErrors, volume, totals, perCase };
  writeJson(join(runDir, o.votes > 1 ? `report-${o.judgeModel}-votes${o.votes}.json` : `report-${o.judgeModel}.json`), report);
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  console.log(`cases ${scored.length}  TP/FP/FN ${totals.tp}/${totals.fp}/${totals.fn}`);
  console.log(`precision ${pct(totals.precision)}  recall ${pct(totals.recall)}  F1 ${pct(totals.f1)}  (judge ${o.judgeModel})`);
  console.log(`findings per case: mean ${volume.meanPerCase.toFixed(1)}, total ${volume.total}`);
  if (missing.length) console.log(missingText);
  if (failed.length) console.log(`reviewer failed on ${failed.length} case(s), scored as zero findings: ${failed.join(', ')}`);
  if (judgeErrors) console.log(`judge errors: ${judgeErrors} pair(s) unparsed; rerun to retry (cached pairs are free)`);
  console.log(`judge spend (list price): $${llm.totalCostUsd.toFixed(2)} over ${llm.calls} calls`);
  return 0;
}
