import { MAX_DIFF_CHARS, parseUnifiedDiff, redactSecrets, withoutSecretFiles } from '@repospector/core';
import type { RunContext } from '../context.js';
import type { DiffParts } from '../diff-parts.js';
import { extrasRecord, incrementalReview } from '../passes.js';
import type { ReviewFinding, RunRecord } from '../run-types.js';
import { inputsOf } from './inputs.js';

function largeDiffNotes(split: DiffParts): { notes: string[]; gaps: string[] } {
  const k = MAX_DIFF_CHARS / 1000;
  const notes = [`The diff is larger than ${k}k characters${split.parts.length > 1 ? `, so it was reviewed in ${split.parts.length} parts` : ''}. The walkthrough and the repository-context, team-rules and linked-issue checks read only the first ${k}k.`];
  const gaps: string[] = [];
  if (split.cutFiles.length) gaps.push(`Too large to review whole (only the first ${k}k characters of each): ${split.cutFiles.join(', ')}.`);
  if (split.droppedFiles.length) gaps.push(`Not reviewed, the diff is too large: ${split.droppedFiles.slice(0, 20).join(', ')}${split.droppedFiles.length > 20 ? ` and ${split.droppedFiles.length - 20} more` : ''}.`);
  return { notes, gaps };
}

/** Reads the diff when the record has none or the head moved; a new diff clears every later step's data. */
async function readDiff<T>(ctx: RunContext<T>, info: { headSha: string; title?: string; description?: string }): Promise<void> {
  const d = ctx.d;
  // Files that are secrets as a whole never reach a model, in any product; known token formats are masked in the rest.
  const fetched = withoutSecretFiles(await d.host.diff());
  let diff = redactSecrets(fetched.diff);
  const notes: string[] = [];
  const gaps: string[] = [];
  if (fetched.removed.length) gaps.push(`Not reviewed, and not sent to the model, because ${fetched.removed.length === 1 ? 'the file' : 'these files'} may hold secrets: ${fetched.removed.slice(0, 20).join(', ')}${fetched.removed.length > 20 ? ` and ${fetched.removed.length - 20} more` : ''}. Check ${fetched.removed.length === 1 ? 'it' : 'them'} by hand.`);
  let incremental: RunRecord<T>['incremental'];
  let carried: ReviewFinding[] | undefined;
  const prev = d.previous;
  if (prev && prev.headSha !== info.headSha && d.changedSince) {
    const changed = await d.changedSince(prev.headSha, info.headSha);
    if (changed) {
      const inc = incrementalReview(diff, changed, prev.findings);
      diff = inc.diff;
      carried = inc.carried;
      incremental = { since: prev.headSha, files: inc.files, carried: inc.carried.length };
    } else notes.push('The pull request history changed since the last review (or the host could not compare), so everything was reviewed again.');
  }
  ctx.set({
    headSha: info.headSha,
    title: info.title ?? '',
    description: info.description,
    diff,
    filesReviewed: parseUnifiedDiff(diff).length,
    review: undefined,
    repoContext: undefined,
    contextReview: undefined,
    extras: undefined,
    rulesReview: undefined,
    requirementsReview: undefined,
    focusReviews: undefined,
    summary: undefined,
    verdicts: undefined,
    findings: undefined,
    incremental,
    carried,
    notes: [...gaps, ...notes],
    gaps,
  });
}

export async function fetchStep<T>(ctx: RunContext<T>): Promise<void> {
  const d = ctx.d;
  const info = await d.host.info();
  if (ctx.run.headSha !== info.headSha || ctx.run.diff === undefined) await readDiff(ctx, info);
  if (ctx.run.extras === undefined && d.extras && ctx.run.headSha) {
    try {
      const x = await d.extras(ctx.run.headSha);
      ctx.checksError = x.checksError;
      ctx.set({ extras: extrasRecord(x) });
    } catch (e) {
      ctx.set({ extras: null });
      ctx.note(`Team rules, linked issues and CI results were not read (${(e as Error).message}).`);
    }
  }
  const { diff, split } = inputsOf(ctx.run);
  if (diff.length > MAX_DIFF_CHARS && !ctx.run.notes.some((n) => n.startsWith('The diff is larger'))) {
    const large = largeDiffNotes(split);
    ctx.note(...large.notes);
    ctx.gap(...large.gaps);
  }
}
