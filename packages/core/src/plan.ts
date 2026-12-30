import type { Category } from './finding.js';
import type { RiskTier } from './risk.js';

/** single: one general reviewer on the extension's measured instructions, then the verifier. */
export type Depth = 'quick' | 'standard' | 'deep' | 'single';

export interface PlanInput {
  readonly tier: RiskTier;
  readonly depth: Depth;
  /** Repo has team rules (.RepoSpector/rules.md, CLAUDE.md, AGENTS.md). */
  readonly hasRules: boolean;
  /** A linked issue with requirements is available. */
  readonly hasIssue: boolean;
}

const ORDER: readonly Category[] = ['logic', 'security', 'concurrency', 'tests', 'duplication', 'rules', 'requirements'];

/** Which specialists run. Depth goes where the risk is; trivial changes get one combined pass. */
export function selectSpecialists(input: PlanInput): Category[] {
  if (input.tier === 'skip') return [];
  // The single reviewer submits under the logic slot; its findings carry their own category.
  if (input.depth === 'single') return ['logic'];
  if (input.depth === 'quick' || (input.tier === 'trivial' && input.depth !== 'deep')) return input.hasIssue && input.depth !== 'quick' ? ['logic', 'requirements'] : ['logic'];

  // A single general reviewer at standard depth was measured 2026-11-30 (PLAN.md): +11 precision, half
  // the cost, but −11 recall and −5 F2 on the 15-PR set; the user kept the specialists (recall first).
  const chosen = new Set<Category>(['logic', 'security', 'tests']);
  if (input.tier === 'high' || input.depth === 'deep') chosen.add('concurrency');
  if (input.depth === 'deep') chosen.add('duplication');
  if (input.hasRules) chosen.add('rules');
  // A linked issue is the only input this specialist has, so it runs whenever one was provided.
  if (input.hasIssue) chosen.add('requirements');
  return ORDER.filter((c) => chosen.has(c));
}
