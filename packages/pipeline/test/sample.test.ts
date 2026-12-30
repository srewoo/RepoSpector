import { describe, expect, it } from 'vitest';
import { AGGREGATE_PROMPT, RECALL_PROMPT } from '@repospector/core';
import { sampledReview } from '../src/sample.js';

const one = '[{"file":"a.ts","line":1,"claim":"x"}]';

describe('sampledReview', () => {
  it('samples the review n times, then merges with one aggregator call', async () => {
    const prompts: string[] = [];
    const call = async (p: string) => {
      prompts.push(p);
      return p.startsWith(AGGREGATE_PROMPT) ? '[{"file":"a.ts","line":1,"claim":"x","support":3}]' : one;
    };
    const r = await sampledReview(call, { title: 'T', diff: 'D', instructions: RECALL_PROMPT, samples: 3 });
    expect(prompts.filter((p) => p.startsWith(RECALL_PROMPT))).toHaveLength(3);
    expect(prompts.filter((p) => p.startsWith(AGGREGATE_PROMPT))).toHaveLength(1);
    expect(r).toEqual({ review: [{ file: 'a.ts', line: 1, claim: 'x' }], support: [3], notes: [] });
  });

  it('falls back to the union of the readable samples when the aggregator reply is unreadable', async () => {
    const call = async (p: string) => (p.startsWith(AGGREGATE_PROMPT) ? 'oops' : one);
    const r = await sampledReview(call, { title: 'T', diff: 'D', instructions: RECALL_PROMPT, samples: 2 });
    expect(r.review).toEqual([{ file: 'a.ts', line: 1, claim: 'x' }]);
    expect(r.support).toEqual([1]);
    expect(r.notes[0]).toMatch(/could not be read/);
  });

  it('returns null when no sample is readable', async () => {
    expect(await sampledReview(async () => 'nothing', { title: 'T', diff: 'D', instructions: RECALL_PROMPT, samples: 2 })).toBeNull();
  });
});
