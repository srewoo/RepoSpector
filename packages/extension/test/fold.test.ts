import { describe, expect, it } from 'vitest';
import { foldAt, TOP_SHOWN } from '../src/results-ui.js';

const f = (confidence: number | undefined, status = 'verified') => ({ confidence, status });

describe('foldAt', () => {
  it('shows everything when a fold would hide at most one finding', () => {
    expect(foldAt([])).toBe(0);
    expect(foldAt([f(90), f(60), f(40), f(20)])).toBe(4);
  });

  it('folds after the first three by default', () => {
    expect(foldAt([f(90), f(60), f(40), f(30), f(20)])).toBe(TOP_SHOWN);
  });

  it('keeps every leading high-confidence finding above the fold', () => {
    expect(foldAt([f(95), f(92), f(90), f(88), f(85), f(60), f(40), f(20)])).toBe(5);
  });

  it('does not count a high score on a refuted or unscored finding', () => {
    expect(foldAt([f(95), f(91), f(90), f(99, 'suspected'), f(undefined), f(10), f(5)])).toBe(3);
  });

  it('uses the cutoff of the model that scored the findings', () => {
    const list = [f(95), f(93), f(92), f(91), f(90), f(60), f(40), f(20)];
    expect(foldAt(list, 'claude-sonnet-5-5')).toBe(5);
    expect(foldAt(list, 'claude-sonnet-5-6')).toBe(3);
    expect(foldAt(list, 'unmeasured-model')).toBe(5);
    expect(foldAt([f(95), f(93), f(92), f(92), f(89), f(60), f(40), f(20)], 'unmeasured-model')).toBe(4);
  });

  it('counts a verified finding scored 70+ with a tool report at the same place as high confidence', () => {
    const tool = { source: 'tsc', line: 1, message: 'm' };
    const list = [{ confidence: 72, status: 'verified', corroboration: tool }, { confidence: 95, status: 'verified' }, { confidence: 90, status: 'verified' }, { confidence: 88, status: 'verified' }, { confidence: 50, status: 'verified' }, { confidence: 40, status: 'verified' }];
    expect(foldAt(list, 'claude-sonnet-5-5')).toBe(4);
  });
});
