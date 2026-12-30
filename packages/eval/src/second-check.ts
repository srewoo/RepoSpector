import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildCalibration, buildVerifyPrompt, HIGH_CONFIDENCE, parseVerdicts, redactSecrets, type Verdict } from '@repospector/core';
import type { RunRecord } from '@repospector/pipeline';
import { candidateText } from './baseline.js';
import { calibrationText } from './calibrate.js';
import type { ReviewJudgement } from './judge.js';
import type { LlmClient } from './llm.js';
import { fetchPrDiff, type MartianCase } from './martian.js';
import { auc } from './ranking.js';
import { assertSameRun, readJson, sha, writeJson } from './run-files.js';

/** One finding of a judged pipeline run, with the pipeline's own verdict and whether the judge matched it to a golden comment. */
export interface SourceFinding {
  readonly caseId: string;
  readonly file: string;
  readonly line: number;
  readonly claim: string;
  readonly confidence?: number | undefined;
  readonly refuted: boolean;
  readonly real: boolean;
}

/** Findings per case in review order (the order the pipeline's own verifier saw), so a second verifier learns nothing from the ranking. */
export function sourceFindings(runDir: string, judgeModel: string): Map<string, SourceFinding[]> {
  const records = readJson<Record<string, RunRecord>>(join(runDir, 'records.json'));
  const report = readJson<{ perCase: Record<string, ReviewJudgement> }>(join(runDir, 'all', `report-${judgeModel}.json`));
  const out = new Map<string, SourceFinding[]>();
  for (const [id, run] of Object.entries(records)) {
    const judged = report.perCase[id];
    if (run.status !== 'done' || !judged?.matches || !run.findings?.length) continue;
    const real = new Set(judged.matches.map((m) => m.candidate));
    const ordered = [...run.findings].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    out.set(id, ordered.map((f) => ({ caseId: id, file: f.file, line: f.line, claim: f.claim, confidence: f.confidence, refuted: f.status === 'suspected', real: real.has(candidateText(f)) })));
  }
  return out;
}

type Stored = Record<string, { verdicts: Verdict[] | null }>;

/** Asks one more model to verify a judged run's findings (the engine's verify request); resumable per case. */
export async function runSecondCheck(cases: readonly MartianCase[], fromDirs: readonly string[], out: string, model: string, llm: LlmClient, judgeModel: string, diffOf: (c: MartianCase) => Promise<string> = (c) => fetchPrDiff(c.repo, c.number)): Promise<void> {
  mkdirSync(out, { recursive: true });
  const manifest = { secondCheckOf: fromDirs, verifier: model, verifyPromptSha: sha(buildVerifyPrompt('', '', [])), effort: 'medium', order: 'review order' };
  assertSameRun(out, manifest, { keys: ['secondCheckOf', 'verifier', 'verifyPromptSha'], cache: 'second.json' });
  writeJson(join(out, 'manifest.json'), manifest);
  const path = join(out, 'second.json');
  const stored: Stored = existsSync(path) ? readJson(path) : {};
  const byId = new Map(cases.map((c) => [c.id, c]));
  const todo = fromDirs.flatMap((dir) => [...sourceFindings(dir, judgeModel)]).filter(([id]) => !stored[id]?.verdicts);
  await Promise.all(
    todo.map(async ([id, findings]) => {
      const c = byId.get(id);
      if (!c) throw new Error(`no case for ${id}`);
      const prompt = buildVerifyPrompt(c.title, redactSecrets(await diffOf(c)), findings);
      let verdicts: Verdict[] | null = null;
      for (let attempt = 0; attempt < 2 && !verdicts; attempt++) verdicts = parseVerdicts((await llm.complete(prompt, { model, system: '', effort: 'medium' })).text);
      stored[id] = { verdicts };
      writeJson(path, stored);
      console.log(`${verdicts ? 'ok ' : 'ERR'} ${id} ${findings.length} findings`);
    }),
  );
}

interface Pair {
  readonly real: boolean;
  readonly first?: number | undefined;
  readonly firstRefuted: boolean;
  readonly second?: number | undefined;
  readonly secondRefuted: boolean;
}

export function pairs(fromDirs: readonly string[], secondDir: string, judgeModel: string): Pair[] {
  const stored = readJson<Stored>(join(secondDir, 'second.json'));
  return fromDirs.flatMap((dir) =>
    [...sourceFindings(dir, judgeModel)].flatMap(([id, findings]) => {
      const byIndex = new Map((stored[id]?.verdicts ?? []).map((v) => [v.index, v]));
      return findings.map((f, i) => ({ real: f.real, first: f.confidence, firstRefuted: f.refuted, second: byIndex.get(i)?.confidence, secondRefuted: byIndex.get(i)?.keep === false }));
    }),
  );
}

const share = (real: number, n: number): string => `${real}/${n}${n ? ` (${((100 * real) / n).toFixed(1)}%)` : ''}`;
const count = (rows: readonly Pair[], keep: (p: Pair) => boolean): string => {
  const hit = rows.filter(keep);
  return share(hit.filter((p) => p.real).length, hit.length);
};

/** How a second verifier compares with the pipeline's own on the same judged findings. Free: reads stored files. */
export function secondCheckText(fromDirs: readonly string[], secondDir: string, judgeModel: string): string {
  const rows = pairs(fromDirs, secondDir, judgeModel);
  const both = rows.filter((p) => p.first !== undefined && p.second !== undefined);
  const high = (v: number | undefined): boolean => (v ?? 0) >= HIGH_CONFIDENCE;
  const score = (of: (p: Pair) => number) => auc(both.map((p) => ({ score: of(p), real: p.real }))).toFixed(3);
  return [
    `findings ${rows.length}, real ${rows.filter((p) => p.real).length}; scored by both ${both.length}`,
    `AUC: pipeline verifier ${score((p) => p.first ?? 0)} · second ${score((p) => p.second ?? 0)} · mean ${score((p) => ((p.first ?? 0) + (p.second ?? 0)) / 2)} · min ${score((p) => Math.min(p.first ?? 0, p.second ?? 0))}`,
    `refuted (real/refuted): pipeline ${count(rows, (p) => p.firstRefuted)} · second ${count(rows, (p) => p.secondRefuted)}`,
    `real / shown in the high tier (≥ ${HIGH_CONFIDENCE}, not refuted): pipeline ${count(rows, (p) => high(p.first) && !p.firstRefuted)} · second ${count(rows, (p) => high(p.second) && !p.secondRefuted)} · both ${count(rows, (p) => high(p.first) && !p.firstRefuted && high(p.second) && !p.secondRefuted)} · either ${count(rows, (p) => (high(p.first) && !p.firstRefuted) || (high(p.second) && !p.secondRefuted))}`,
    `pipeline high tier, second disagrees (below ${HIGH_CONFIDENCE} or refuted): ${count(rows, (p) => high(p.first) && !p.firstRefuted && (!high(p.second) || p.secondRefuted))}`,
    'second verifier alone:',
    calibrationText(buildCalibration(rows.map((p) => ({ confidence: p.second, real: p.real })))),
  ].join('\n');
}
