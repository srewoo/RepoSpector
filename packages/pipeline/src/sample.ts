import { buildAggregatePrompt, buildReviewPrompt, mergePasses, parseAggregateReply, parseBaselineReply, type BaselineFinding } from '@repospector/core';

export interface SampleInput {
  readonly title: string;
  readonly diff: string;
  readonly instructions: string;
  readonly description?: string | undefined;
  readonly samples: number;
}

export interface SampledReview {
  readonly review: BaselineFinding[];
  /** How many samples reported each finding (same order as review). */
  readonly support: number[];
  readonly notes: string[];
}

/**
 * Self-aggregation: the review pass `samples` times in parallel, then one call merges them (keeps every
 * distinct defect, counts support). Unreadable aggregator reply → union of the samples (support 1).
 * Null when no sample is readable.
 */
export async function sampledReview(call: (prompt: string) => Promise<string>, s: SampleInput): Promise<SampledReview | null> {
  const prompt = buildReviewPrompt(s.title, s.diff, s.instructions, s.description);
  const replies = await Promise.all(Array.from({ length: s.samples }, () => call(prompt)));
  const lists = replies.map(parseBaselineReply).filter((l): l is BaselineFinding[] => l !== null);
  if (lists.length === 0) return null;
  const merged = parseAggregateReply(await call(buildAggregatePrompt(s.title, s.diff, lists)), lists.length);
  if (merged) return { review: merged.map(({ support: _s, ...f }) => f), support: merged.map((f) => f.support), notes: [] };
  const union = lists.reduce<BaselineFinding[]>((acc, l) => mergePasses(acc, l), []);
  return { review: union, support: union.map(() => 1), notes: ['The merge of the review samples could not be read; findings are the union of the samples.'] };
}
