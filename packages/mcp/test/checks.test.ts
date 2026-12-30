import { checksLine } from '@repospector/core';
import { describe, expect, it } from 'vitest';
import { checkSummary, outcomeOf, type McpCheck } from '../src/checks.js';
import { formatResult } from '../src/pipeline/result.js';
import type { McpRecord } from '../src/pipeline/session.js';
import type { StoredRun } from '../src/store.js';

const check = (name: string, status?: 'passed' | 'failed', exitCode?: number): McpCheck => ({ name, ...outcomeOf(status, exitCode), diagnostics: [] });

describe('submitted check outcomes', () => {
  it('is unknown, never passed, with neither a status nor an exit code', () => {
    expect(outcomeOf(undefined, undefined)).toEqual({ status: 'pending', unknown: true });
    expect(outcomeOf(undefined, 0)).toEqual({ status: 'passed' });
    expect(outcomeOf(undefined, 2)).toEqual({ status: 'failed' });
    expect(outcomeOf('passed', undefined)).toEqual({ status: 'passed' });
  });

  it('names unknown checks apart from passed and running ones', () => {
    expect(checkSummary([check('lint')])).toBe('CI: 1 with unknown outcome (lint).');
    expect(checkSummary([check('test', undefined, 0), check('lint')])).toBe('CI: 1 passed or skipped, 1 with unknown outcome (lint).');
  });

  it('corrects the pipeline note of a finished review', () => {
    const results = [check('lint')];
    const entry = { checks: { results, diagnostics: [] }, plan: { files: [], skipped: [], notIncluded: [], specialists: [], inputs: { rules: { text: '', files: [] }, definitionsText: '' } } } as unknown as StoredRun;
    const record = { id: 'r', notes: [checksLine(results), 'other'] } as unknown as McpRecord;
    expect(formatResult(entry, record).notes).toEqual(['CI: 1 with unknown outcome (lint).', 'other']);
  });
});
