import { describe, expect, it } from 'vitest';
import { AGGREGATE_PROMPT, buildAggregatePrompt, parseAggregateReply } from '../src/review/aggregate.js';

describe('aggregate prompt', () => {
  it('lists each sample as its own untrusted block and keeps every distinct defect', () => {
    const p = buildAggregatePrompt('T', 'D', [[{ file: 'a.ts', line: 1, claim: 'x' }], []]);
    expect(p.startsWith(AGGREGATE_PROMPT)).toBe(true);
    expect(p).toContain('<review n="1">\n0. a.ts:1 — x\n</review>');
    expect(p).toContain('<review n="2">\n(no findings)\n</review>');
    expect(AGGREGATE_PROMPT).toMatch(/even if only one reviewer/);
  });

  it('parses support, clamping it to 1..samples, and rejects malformed replies', () => {
    expect(parseAggregateReply('[{"file":"a.ts","line":1,"claim":"c","support":2}]', 3)).toEqual([{ file: 'a.ts', line: 1, claim: 'c', support: 2 }]);
    expect(parseAggregateReply('[{"file":"a.ts","line":1,"claim":"c","support":9}]', 3)?.[0]?.support).toBe(3);
    expect(parseAggregateReply('[{"file":"a.ts","line":1,"claim":"c"}]', 3)?.[0]?.support).toBe(1);
    expect(parseAggregateReply('nope', 3)).toBeNull();
  });
});
