import { applyFeedback, CATEGORIES, fingerprint, type Category, type MeaningMatch, type Verdict } from '@repospector/core';
import type { RunContext } from '../context.js';
import type { AnchoredFinding } from '../diff-parts.js';
import { ciFindings, corroborate, extrasNotes, toolBackedFirst } from '../passes.js';
import type { ReviewFinding, RunRecord } from '../run-types.js';
import { inputsOf, mergedReview, type Origin } from './inputs.js';

const UNREADABLE_VERIFY = 'The verifier reply could not be read, so findings are shown unchecked.';

/** Highest confidence first; findings without a score after scored ones; ties keep the review's order. */
export function byConfidence<T extends { readonly confidence?: number | undefined }>(findings: readonly T[]): T[] {
  return findings.map((f, i) => ({ f, i })).sort((a, b) => (b.f.confidence ?? -1) - (a.f.confidence ?? -1) || a.i - b.i).map(({ f }) => f);
}

function categoryOf(o: Origin): Category {
  if (o.source === 'rules' || o.source === 'requirements') return o.source;
  return o.source === 'focus' && (CATEGORIES as readonly string[]).includes(o.area ?? '') ? (o.area as Category) : 'logic';
}

/** Each finding with its verdict: verified, suspected (with the reason) or unchecked. Nothing is dropped. */
function label(review: readonly AnchoredFinding[], origins: readonly Origin[], verdicts: readonly Verdict[] | null | undefined): ReviewFinding[] {
  const byIndex = new Map((verdicts ?? []).map((v) => [v.index, v]));
  return review.map((f, i) => {
    const v = byIndex.get(i);
    const o = origins[i] ?? { source: 'review' };
    const category = categoryOf(o);
    const status = !verdicts || !v ? 'unchecked' : v.keep ? 'verified' : 'suspected';
    return {
      id: `f${i + 1}`,
      file: f.file,
      line: f.line,
      claim: f.claim,
      status,
      ...(v && !v.keep ? { suspectedBecause: v.reason } : {}),
      ...(v?.confidence !== undefined ? { confidence: v.confidence } : {}),
      ...(v?.impact ? { impact: v.impact } : {}),
      ...(o.source === 'context' ? { fromContext: true as const } : {}),
      ...(o.source === 'rules' || o.source === 'requirements' ? { source: o.source } : {}),
      ...(o.source === 'focus' ? { source: 'focus' as const, area: o.area } : {}),
      ...(f.location ? { location: f.location } : {}),
      fingerprint: fingerprint({ file: f.file, category, claim: f.claim }),
      category,
    };
  });
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** What the result says about how the review was done, after the notes the steps left. */
function closingNotes<T>(ctx: RunContext<T>, labelled: readonly ReviewFinding[], backed: readonly ReviewFinding[]): string[] {
  const run: RunRecord<T> = ctx.run;
  const notes: string[] = [];
  const outside = labelled.filter((f) => f.location).length;
  if (outside > 0) notes.push(`${outside} finding${plural(outside, ' points', 's point')} at a file or line that is not in this diff (marked "Outside the diff"). Read ${plural(outside, 'it', 'them')} with extra care: the model did not see that code in the diff.`);
  const confirmed = backed.filter((f) => f.corroboration).length;
  if (confirmed > 0) notes.push(`${confirmed} finding${plural(confirmed, ' is', 's are')} at a place where a linter, type checker or test also reported a problem (marked "Also flagged by"). The tool may mean a different problem: read its message on the tag.`);
  if (ctx.d.verifier && run.verdicts) notes.push(`Findings were checked by a second model (${ctx.d.verifier.provider.model}).`);
  const rc = run.repoContext;
  if (rc?.definitions && run.contextReview !== undefined) notes.push(`Also reviewed with code from other files: ${rc.definitions} definition${plural(rc.definitions, '', 's')} of what this change calls, from ${rc.indexedFiles} indexed files.`);
  else if (rc && !rc.definitions) notes.push('Read the repository: nothing this change calls is defined elsewhere in it, so no second pass was needed.');
  const inc = run.incremental;
  if (inc) notes.push(`Re-review: only the ${inc.files} file${plural(inc.files, '', 's')} changed since ${inc.since.slice(0, 7)} were reviewed; ${inc.carried} earlier finding${plural(inc.carried, '', 's')} in other files ${plural(inc.carried, 'is', 'are')} listed after the new ones.`);
  // Only the focused passes that ran: one that failed left its own note.
  const areas = (ctx.d.focus ?? []).map((f) => f.area).filter((a) => run.focusReviews?.[a] !== undefined);
  if (areas.length) notes.push(`Also reviewed by focused passes on: ${areas.join(', ')}.`);
  return [...notes, ...extrasNotes(run, ctx.checksError)];
}

/** Meaning-based feedback matching when it is on; a failure becomes a note and word overlap is used alone. */
async function meaningMatch<T>(ctx: RunContext<T>, fresh: readonly ReviewFinding[], notes: string[]): Promise<MeaningMatch | undefined> {
  const d = ctx.d;
  if (!d.meaning || d.feedback.length === 0 || fresh.length === 0) return undefined;
  try {
    return await d.meaning([...d.feedback.map((e) => e.claim), ...fresh.map((f) => f.claim)]);
  } catch (e) {
    notes.push(`Meaning-based matching was unavailable (${(e as Error).message}); findings were compared with your feedback by shared words only.`);
    return undefined;
  }
}

export async function filterStep<T>(ctx: RunContext<T>): Promise<void> {
  const { diff } = inputsOf(ctx.run);
  const { review, origins } = mergedReview(ctx.run, diff, ctx.d.focus);
  const verdicts = ctx.run.verdicts;
  const labelled = label(review, origins, verdicts);
  const backed = corroborate(labelled, ctx.run.extras?.checks, diff);
  const fresh = [...backed, ...ciFindings(ctx.run.extras?.checks, diff, labelled.length + 1)];
  const unverified = verdicts === null && review.length > 0;
  const notes = unverified ? [...ctx.run.notes, UNREADABLE_VERIFY] : [...ctx.run.notes];
  const gaps = unverified ? [...(ctx.run.gaps ?? []), UNREADABLE_VERIFY] : ctx.run.gaps;
  const sameMeaning = await meaningMatch(ctx, fresh, notes);
  notes.push(...closingNotes(ctx, labelled, backed));
  // Rank, never delete: most likely first; applyFeedback then moves suspected ones below verified. Earlier findings come last.
  const ranked = [...applyFeedback(toolBackedFirst(byConfidence(fresh)), ctx.d.feedback, sameMeaning), ...(ctx.run.carried ?? [])];
  // The diff, repository code, rules and issue texts are kept only while running (for resume); only counts remain.
  const run = ctx.run;
  const repoContext = run.repoContext ? { definitions: run.repoContext.definitions, indexedFiles: run.repoContext.indexedFiles } : run.repoContext;
  const extras = run.extras ? { ...run.extras, rulesText: undefined, issuesText: undefined } : run.extras;
  await ctx.save({ status: 'done', findings: ranked, notes, gaps, diff: undefined, description: undefined, repoContext, extras, verifiedBy: ctx.verifier.provider.model });
}
