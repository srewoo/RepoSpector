import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCalibration, type CalibrationBand } from '@repospector/core';
import type { RunRecord } from '@repospector/pipeline';
import { candidateText } from './baseline.js';
import type { ReviewJudgement } from './judge.js';

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;

/** Every scored finding of judged extension-pipeline runs, with whether the judge matched it to a golden comment. */
export function scoredFindings(runDirs: readonly string[], judgeModel: string): { confidence?: number | undefined; real: boolean }[] {
  return runDirs.flatMap((dir) => {
    const records = readJson<Record<string, RunRecord>>(join(dir, 'records.json'));
    const report = readJson<{ perCase: Record<string, ReviewJudgement> }>(join(dir, 'all', `report-${judgeModel}.json`));
    return Object.entries(records).flatMap(([id, run]) => {
      const judged = report.perCase[id];
      if (run.status !== 'done' || !judged) return [];
      if (!judged.matches) throw new Error(`report for ${id} in ${dir} has no match pairs; re-run judge (cached pairs are free)`);
      const real = new Set(judged.matches.map((m) => m.candidate));
      return (run.findings ?? []).map((f) => ({ confidence: f.confidence, real: real.has(candidateText(f)) }));
    });
  });
}

/** The confidence bands of the given runs: the table core's CALIBRATION was copied from. */
export function calibrate(runDirs: readonly string[], judgeModel: string): CalibrationBand[] {
  return buildCalibration(scoredFindings(runDirs, judgeModel));
}

export function calibrationText(bands: readonly CalibrationBand[]): string {
  const rows = bands.map((b) => `${String(b.min).padStart(3)}–${String(Math.min(b.max, 100)).padEnd(3)} | ${String(b.findings).padStart(8)} | ${String(b.real).padStart(4)} | ${b.findings ? `${((100 * b.real) / b.findings).toFixed(1)}%` : 'n/a'}`);
  return ['confidence | findings | real | share real', ...rows].join('\n');
}
