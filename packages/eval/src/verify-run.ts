import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { prepareCheckout } from './checkout.js';
import { ClaudeCliClient } from './llm.js';
import { fetchPrDiff, type MartianCase } from './martian.js';
import { CACHE_DIR, type PredictionEntry, type Predictions } from './predictions.js';
import { assertSameRun, readJson, sha, writeJson } from './run-files.js';
import { VERIFY_PROMPT, VERIFY_REPO_ADDENDUM, verifyFindings } from './verify.js';

type Verified = PredictionEntry & { dropped?: unknown; unverified?: number };

async function verifyCase(c: MartianCase, src: PredictionEntry | undefined, llm: ClaudeCliClient, model: string, repoContext: boolean): Promise<Verified> {
  if (!src?.findings) return { findings: null, truncated: false, error: 'no source findings' };
  try {
    const diff = await fetchPrDiff(c.repo, c.number);
    const repoDir = repoContext ? (await prepareCheckout({ cacheDir: CACHE_DIR, repo: c.repo, number: c.number })).dir : undefined;
    const v = await verifyFindings(c.title, diff, src.findings, llm, model, repoDir);
    console.log(`${c.id} kept ${v.kept.length}/${src.findings.length} turns ${v.turns ?? '?'}${v.parseFailed ? ' (PARSE FAILED)' : ''}`);
    return { findings: v.kept, truncated: src.truncated, dropped: v.dropped, unverified: v.unverified, turns: v.turns, ...(v.parseFailed ? { error: 'verifier reply unparseable; kept all' } : {}) };
  } catch (e) {
    return { findings: src.findings, truncated: src.truncated, error: `verify failed, kept all: ${(e as Error).message.slice(0, 200)}` };
  }
}

export async function runVerify(cases: MartianCase[], fromDir: string, runDir: string, model: string, repoContext: boolean): Promise<void> {
  mkdirSync(runDir, { recursive: true });
  const source = readJson<Predictions>(join(fromDir, 'predictions.json'));
  const llm = new ClaudeCliClient(4);
  const predPath = join(runDir, 'predictions.json');
  const promptSha = sha(repoContext ? VERIFY_PROMPT + VERIFY_REPO_ADDENDUM : VERIFY_PROMPT);
  const manifest = { reviewer: repoContext ? 'baseline+verify-repo' : 'baseline+verify', from: fromDir, model, promptSha, cases: cases.map((c) => c.id) };
  // Resume: keep successful entries, redo only errored or missing ones.
  assertSameRun(runDir, manifest, { keys: ['promptSha', 'model', 'from'], cache: 'predictions.json' });
  const preds: Record<string, Verified> = existsSync(predPath) ? readJson(predPath) : {};
  writeJson(join(runDir, 'manifest.json'), manifest);
  await Promise.all(
    cases.map(async (c) => {
      if (preds[c.id] && !preds[c.id]?.error) return;
      preds[c.id] = await verifyCase(c, source[c.id], llm, model, repoContext);
    }),
  );
  writeJson(predPath, preds);
  console.log(`verify spend (list price): $${llm.totalCostUsd.toFixed(2)} over ${llm.calls} calls`);
}

