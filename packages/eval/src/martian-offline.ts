import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoldenFile, type MartianCase } from './martian.js';
import { MERGE_LINE_WINDOW, mergeFindings } from './merge.js';
import type { PredictionEntry } from './predictions.js';
import { parseRegressionFile } from './regressions.js';
import { readJson, writeJson } from './run-files.js';

/** The commands that only read and write files: importing golden sets and merging two runs. */
export function importCases(dir: string, out: string, regressions: boolean): void {
  // Regression dirs also hold verification.json and the generated cases.json; only golden*.json are cases.
  const files = readdirSync(dir).filter((f) => (regressions ? /^golden.*\.json$/.test(f) : f.endsWith('.json'))).sort();
  const cases = regressions ? parseRegressionFile(files.flatMap((f) => readJson<unknown[]>(join(dir, f)))) : files.flatMap((f) => parseGoldenFile(readJson(join(dir, f))));
  writeJson(out, cases);
  console.log(`${cases.length} cases, ${cases.reduce((n, c) => n + c.golden.length, 0)} golden comments -> ${out}`);
}

export function runMerge(cases: MartianCase[], firstDir: string, secondDir: string, runDir: string): void {
  mkdirSync(runDir, { recursive: true });
  const a = readJson<Record<string, PredictionEntry>>(join(firstDir, 'predictions.json'));
  const b = readJson<Record<string, PredictionEntry>>(join(secondDir, 'predictions.json'));
  const out: Record<string, PredictionEntry> = {};
  for (const c of cases) {
    const fa = a[c.id]?.findings;
    const fb = b[c.id]?.findings;
    if (!fa && !fb) out[c.id] = { findings: null, truncated: false, error: 'both passes failed' };
    else out[c.id] = { findings: mergeFindings(fa ?? [], fb ?? []), truncated: Boolean(a[c.id]?.truncated || b[c.id]?.truncated) };
  }
  writeJson(join(runDir, 'predictions.json'), out);
  writeJson(join(runDir, 'manifest.json'), { reviewer: 'union of two passes', first: firstDir, second: secondDir, rule: `same file within ${MERGE_LINE_WINDOW} lines` });
  const n = (r: Record<string, PredictionEntry>) => cases.reduce((s, c) => s + (r[c.id]?.findings?.length ?? 0), 0);
  console.log(`first ${n(a)} + second ${n(b)} -> merged ${n(out)} findings`);
}

