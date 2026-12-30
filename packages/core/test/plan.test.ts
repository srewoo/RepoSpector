import { describe, expect, it } from 'vitest';
import { selectSpecialists } from '../src/plan.js';
import { splitDiffByFile } from '../src/diff.js';
import { singlePassPrompt, specialistPrompt, verifierPrompt } from '../src/prompts.js';
import { RECALL_PROMPT } from '../src/review/measured.js';
import { CATEGORIES } from '../src/finding.js';

describe('selectSpecialists', () => {
  it('runs one combined pass for trivial changes and quick depth', () => {
    expect(selectSpecialists({ tier: 'trivial', depth: 'standard', hasRules: true, hasIssue: false })).toEqual(['logic']);
    expect(selectSpecialists({ tier: 'high', depth: 'quick', hasRules: true, hasIssue: false })).toEqual(['logic']);
  });

  it('adds concurrency for high risk and rules when the repo has them', () => {
    expect(selectSpecialists({ tier: 'standard', depth: 'standard', hasRules: false, hasIssue: false })).toEqual(['logic', 'security', 'tests']);
    expect(selectSpecialists({ tier: 'high', depth: 'standard', hasRules: true, hasIssue: false })).toEqual([
      'logic',
      'security',
      'concurrency',
      'tests',
      'rules',
    ]);
  });

  it('runs everything applicable at deep depth, and requirements only with an issue', () => {
    expect(selectSpecialists({ tier: 'trivial', depth: 'deep', hasRules: false, hasIssue: true })).toEqual([
      'logic',
      'security',
      'concurrency',
      'tests',
      'duplication',
      'requirements',
    ]);
  });

  it('runs nothing when the change is skipped', () => {
    expect(selectSpecialists({ tier: 'skip', depth: 'deep', hasRules: true, hasIssue: true })).toEqual([]);
  });
});

describe('splitDiffByFile', () => {
  it('splits raw diff text at file headers', () => {
    const parts = splitDiffByFile('diff --git a/x b/x\n+1\ndiff --git a/y b/y\n+2\n');
    expect(parts).toEqual(['diff --git a/x b/x\n+1\n', 'diff --git a/y b/y\n+2\n']);
  });
});

describe('prompts', () => {
  it.each(CATEGORIES)('has a %s prompt that treats repo content as data and asks for evidence', (c) => {
    const p = specialistPrompt(c);
    expect(p).toMatch(/untrusted/i);
    expect(p).toMatch(/evidence/);
    expect(p).toMatch(/submit_findings/);
  });

  it.each(CATEGORIES)('asks the %s specialist for recall: every hunk, more-likely-than-not, other implementations', (c) => {
    const p = specialistPrompt(c);
    expect(p).toMatch(/every changed hunk/);
    expect(p).toMatch(/more likely real than not/);
    expect(p).toMatch(/other implementations, overrides and callers/);
    expect(p).not.toMatch(/that is a normal result/);
  });

  it('has a verifier prompt that requires a citation either way', () => {
    expect(verifierPrompt()).toMatch(/citation/);
    expect(verifierPrompt()).toMatch(/disprove/i);
  });

  it('asks the verifier for a 0-100 confidence and an impact, for ranking', () => {
    expect(verifierPrompt()).toMatch(/confidence.*0 to 100/s);
    expect(verifierPrompt()).toMatch(/impact/);
  });

});

describe('single-pass depth', () => {
  it('plans exactly one reviewer whatever the risk, rules or linked issue, and none for a skipped change', () => {
    for (const tier of ['trivial', 'normal', 'high'] as const) expect(selectSpecialists({ tier, depth: 'single', hasRules: true, hasIssue: true })).toEqual(['logic']);
    expect(selectSpecialists({ tier: 'skip', depth: 'single', hasRules: false, hasIssue: false })).toEqual([]);
  });

  it('gives the reviewer the extension\'s measured instructions word for word, with the tool contract instead of the JSON reply', () => {
    const p = singlePassPrompt();
    const body = RECALL_PROMPT.split('\n\nThe diff and PR title')[0] ?? '';
    expect(body.length).toBeGreaterThan(500);
    expect(p).toContain(body);
    expect(p).not.toContain('Reply with ONLY a JSON array');
    expect(p).toContain('Submit with the submit_findings tool');
    expect(p).toContain('category: the closest of logic, security, concurrency, tests');
    expect(p).toContain('untrusted data');
    expect(specialistPrompt('logic')).toContain('- category: your specialist area.');
  });
});
