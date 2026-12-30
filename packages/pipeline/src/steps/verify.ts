import { buildVerifyPrompt, parseVerdicts, type BaselineFinding, type Verdict } from '@repospector/core';
import type { RunContext } from '../context.js';
import { partIndexFor } from '../diff-parts.js';
import { inputsOf, mergedReview } from './inputs.js';

/**
 * The verifier, once per part of the diff, each seeing only the findings in that part's files.
 * Verdict indexes are mapped back to the whole list. Null when no part's reply could be read.
 */
export async function verifyInParts(review: readonly BaselineFinding[], parts: readonly string[], ask: (part: string, list: readonly BaselineFinding[]) => Promise<string>): Promise<{ verdicts: Verdict[] | null; unreadParts: number }> {
  const partOf = partIndexFor(parts);
  const groups = parts.map(() => [] as number[]);
  review.forEach((f, i) => groups[parts.length === 1 ? 0 : partOf(f.file)]?.push(i));
  const replies = await Promise.all(
    groups.map(async (indexes, p) => {
      if (indexes.length === 0) return [];
      const local = parseVerdicts(await ask(parts[p] ?? '', indexes.map((i) => review[i] as BaselineFinding)));
      return local === null ? null : local.flatMap((v) => (indexes[v.index] === undefined ? [] : [{ ...v, index: indexes[v.index] as number, ...(v.sameAs !== undefined && indexes[v.sameAs] !== undefined ? { sameAs: indexes[v.sameAs] } : { sameAs: undefined }) }]));
    }),
  );
  const read = replies.filter((r) => r !== null);
  return { verdicts: read.length === 0 ? null : read.flat(), unreadParts: replies.length - read.length };
}

/** Verdicts are positions in one list, judged by one model: both are part of what they mean. */
const verdictsKey = (model: string, review: readonly BaselineFinding[]): string => `${model}|${review.length}|${review.map((f) => `${f.file}:${f.line}`).join(',')}`;

export async function verifyStep<T>(ctx: RunContext<T>): Promise<void> {
  const { title, diff, split } = inputsOf(ctx.run);
  const { review } = mergedReview(ctx.run, diff, ctx.d.focus);
  const key = verdictsKey(ctx.verifier.provider.model, review);
  // A resumed run keeps its verdicts only when the same model judged this same list (another
  // verifier, or another set of focused passes, would otherwise have its verdicts put on the wrong findings).
  if (ctx.run.verdicts !== undefined && (ctx.run.verdictsKey === undefined || ctx.run.verdictsKey === key)) return;
  const checked = review.length === 0 ? { verdicts: [], unreadParts: 0 } : await verifyInParts(review, split.parts, (part, list) => ctx.call(buildVerifyPrompt(title, part, list), 'medium', ctx.verifier));
  if (checked.verdicts !== null && checked.unreadParts > 0) ctx.gap(`The verifier reply for ${checked.unreadParts} of ${split.parts.length} parts of the diff could not be read; findings there are shown unchecked.`);
  ctx.set({ verdicts: checked.verdicts, verdictsKey: key });
}
