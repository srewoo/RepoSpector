import { buildDefinitionsPrompt, buildReviewPrompt, parseBaselineReply, RECALL_PROMPT, type BaselineFinding } from '@repospector/core';
import { ReplyError, type RunContext } from '../context.js';
import { findingsPass, ISSUES_CHECK, requirementsPass, RULES_CHECK, rulesPass, summaryPass } from '../passes.js';
import { sampledReview } from '../sample.js';
import { inputsOf, type Inputs } from './inputs.js';

const UNREADABLE_REVIEW = 'The model reply could not be read as a list of findings. Run the review again.';

export async function contextStep<T>(ctx: RunContext<T>): Promise<void> {
  const d = ctx.d;
  const { diff, hasDiff } = inputsOf(ctx.run);
  if (!hasDiff || ctx.run.repoContext !== undefined || !d.repoContext || !ctx.run.headSha) return;
  try {
    ctx.set({ repoContext: await d.repoContext({ diff, headSha: ctx.run.headSha }) });
  } catch (e) {
    ctx.set({ repoContext: null });
    ctx.note(`Repository context was not used (${(e as Error).message}), so this review read the diff only.`);
  }
}

/** The measured review. It always runs, and the run fails without it; the other passes run beside it, never instead. */
async function plainPass<T>(ctx: RunContext<T>, { title, split, diff }: Inputs): Promise<void> {
  const d = ctx.d;
  const instructions = d.reviewPrompt ?? RECALL_PROMPT;
  if ((d.reviewSamples ?? 1) > 1) {
    const s = await sampledReview((p) => ctx.call(p, 'high'), { title, diff, instructions, description: ctx.run.description, samples: d.reviewSamples ?? 1 });
    if (!s) throw new ReplyError(UNREADABLE_REVIEW);
    ctx.set({ review: s.review, reviewSupport: s.support });
    ctx.note(...s.notes);
    return;
  }
  const replies = await Promise.all(split.parts.map(async (part) => parseBaselineReply(await ctx.call(buildReviewPrompt(title, part, instructions, ctx.run.description), 'high'))));
  const read = replies.filter((r) => r !== null);
  if (read.length === 0) throw new ReplyError(UNREADABLE_REVIEW);
  if (read.length < replies.length) ctx.gap(`The model reply for ${replies.length - read.length} of ${replies.length} parts of the diff could not be read; those parts are missing from this review.`);
  ctx.set({ review: read.flat() });
}

const CONTEXT_PASS = 'repository-context pass';

/** The second pass, with code from other files. A failed call or an unreadable reply costs this pass only: the plain review still stands. */
async function contextPass<T>(ctx: RunContext<T>, { title, diff }: Inputs, contextText: string, notes: string[]): Promise<readonly BaselineFinding[] | null> {
  try {
    const r = parseBaselineReply(await ctx.call(buildDefinitionsPrompt(title, diff, contextText), 'high'));
    if (!r) notes.push(`The ${CONTEXT_PASS} reply could not be read; findings come from the plain review only.`);
    return r;
  } catch (e) {
    notes.push(`The ${CONTEXT_PASS} did not run (${(e as Error).message}); findings come from the plain review only.`);
    return null;
  }
}

/**
 * Every pass the record still lacks, in parallel. Each stores its own result as soon as it has one,
 * so a run that stops mid-review repeats only the passes that had not finished.
 */
export async function reviewStep<T>(ctx: RunContext<T>): Promise<void> {
  const inputs = inputsOf(ctx.run);
  const { title, diff, hasDiff } = inputs;
  const run = ctx.run;
  if (!hasDiff) {
    ctx.set({ review: run.review ?? [] });
    return;
  }
  const done = (work: Promise<void>): Promise<void> => work.then(() => ctx.save());
  const jobs: Promise<void>[] = [];
  // Notes of the optional passes are added after all of them, in this order, whichever finishes first.
  const notes: Record<string, string[]> = {};
  /**
   * A pass beside the measured review. Null (it did not run, or its reply was unreadable) stores
   * nothing: the result then never claims the check, and a resumed run tries it again. A pass that
   * succeeds on a later try clears the note its earlier failure left.
   */
  const optional = (what: string, pass: (notes: string[]) => Promise<readonly BaselineFinding[] | null>, store: (found: readonly BaselineFinding[]) => void): void => {
    const own = (notes[what] = []);
    const work = pass(own).then((found) => {
      if (found === null) return;
      store(found);
      ctx.set({ notes: ctx.run.notes.filter((n) => !n.startsWith(`The ${what} `)) });
    });
    jobs.push(done(work));
  };

  if (!run.review) jobs.push(done(plainPass(ctx, inputs)));
  const contextText = run.repoContext?.text ?? '';
  if (!run.contextReview && contextText) optional(CONTEXT_PASS, (n) => contextPass(ctx, inputs, contextText, n), (contextReview) => ctx.set({ contextReview }));
  if (run.summary === undefined) jobs.push(done(summaryPass(ctx.call, title, diff).then((summary) => ctx.set({ summary }))));
  const rules = run.extras?.rulesText;
  if (!run.rulesReview && rules) optional(RULES_CHECK, (n) => rulesPass(ctx.call, title, diff, rules, n), (rulesReview) => ctx.set({ rulesReview }));
  const issues = run.extras?.issuesText;
  if (!run.requirementsReview && issues) optional(ISSUES_CHECK, (n) => requirementsPass(ctx.call, title, diff, issues, n), (requirementsReview) => ctx.set({ requirementsReview }));
  for (const f of ctx.d.focus ?? []) {
    if (run.focusReviews?.[f.area]) continue;
    optional(
      `${f.area} pass`,
      (n) => findingsPass(ctx.call, buildReviewPrompt(title, diff, f.instructions, ctx.run.description), `${f.area} pass`, n),
      (found) => ctx.set({ focusReviews: { ...ctx.run.focusReviews, [f.area]: found } }),
    );
  }
  // Every pass ends before a failure is reported: what the others finished is stored for the retry,
  // their notes are kept, and nothing is still writing to the record after the run says "failed".
  const settled = await Promise.allSettled(jobs);
  ctx.note(...Object.values(notes).flat());
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failed) throw failed.reason;
}
