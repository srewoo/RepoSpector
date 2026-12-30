import { diagnosticFingerprint, onChangedLines, redactSecrets, ReviewRun, type CiCheck } from '@repospector/core';
import type { GitRepo } from '../git.js';
import type { ReviewPlan } from '../plan.js';
import { MemorySource } from '../remote/memory-source.js';
import { RevisionSource } from '../source.js';
import type { StoredRun } from '../store.js';
import type { RunFile, StoredPlan } from './persist.js';

/** Check problems on lines the change adds, with the ids (c1, c2, …) they are posted under. */
export function checkDiagnostics(results: readonly CiCheck[], reviewedDiff: string): NonNullable<StoredRun['checks']>['diagnostics'] {
  return onChangedLines(results.flatMap((r) => r.diagnostics), reviewedDiff)
    .slice(0, 100)
    .map((d, i) => ({ ...d, id: `c${i + 1}`, fingerprint: diagnosticFingerprint(d) }));
}

/**
 * What is written to disk of a plan. Diffs are stored with secrets masked. A finished review keeps
 * no code: the reviewed diff, rules, description and definitions are dropped (a pull/merge request's
 * diff stays, masked, because posting needs its line ranges).
 */
export function storedPlan(plan: ReviewPlan, done: boolean): StoredPlan {
  const { source: _source, contextPages: _pages, ...rest } = plan;
  return {
    ...rest,
    reviewedDiff: done ? '' : redactSecrets(plan.reviewedDiff),
    ...(plan.remote ? { remote: { url: plan.remote.url, diff: redactSecrets(plan.remote.diff) } } : {}),
    inputs: done ? { title: plan.inputs.title, description: '', rules: { text: '', files: plan.inputs.rules.files }, definitionsText: '' } : plan.inputs,
  };
}

/**
 * A stored run brought back after a restart, without its session (the caller attaches one).
 * Undefined when it belongs to another clone. Files are read again from the clone at the reviewed
 * revision; for a pull/merge request the provided files are gone, so get_context finds nothing.
 */
export function restoreRun(file: RunFile, repo: GitRepo | undefined): Omit<StoredRun, 'session'> | undefined {
  const target = file.record.target;
  if (target.kind === 'local' && target.root !== repo?.root) return undefined;
  const source = target.kind === 'local' && repo ? new RevisionSource(repo, file.plan.head) : new MemorySource();
  const plan: ReviewPlan = { ...file.plan, source, contextPages: [] };
  return {
    run: new ReviewRun(file.record.id, [], source),
    plan,
    flow: 'pipeline',
    ...(file.issues ? { issues: file.issues } : {}),
    ...(file.checks ? { checks: { results: file.checks, diagnostics: checkDiagnostics(file.checks, plan.reviewedDiff) } } : {}),
    ...(file.carried ? { carried: file.carried } : {}),
    ...(file.historyKey ? { historyKey: file.historyKey } : {}),
  };
}
