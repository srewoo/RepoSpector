import { BASELINE_PROMPT, DEFINITIONS_ADDENDUM, DEFINITIONS_MAX_CHARS, MAX_DIFF_CHARS, VERIFY_PROMPT } from '@repospector/core';
import { MAX_PARTS } from './diff-parts.js';
import { estimateCost, type ModelChoice } from './model.js';

export interface CostEstimate {
  readonly lowUsd: number;
  readonly highUsd: number;
}

/**
 * Rough cost of one review before it runs: plain review pass + verifier + a short walkthrough, plus
 * (with repository context) a second review pass with up to DEFINITIONS_MAX_CHARS of code. ~4
 * characters per token for input; output from a short answer to a long one with thinking. Rules and
 * linked-issue passes, when the pull request has them, add up to one more pass each (not included).
 * A diff larger than one prompt is reviewed and verified in up to MAX_PARTS parts, each with its own
 * instructions and its own answer; the walkthrough and the context pass read the first part only.
 */
export function estimateReview(diffChars: number, prices: ModelChoice | null, withContext = false): CostEstimate | null {
  if (!prices) return null;
  const diff = Math.min(diffChars, MAX_DIFF_CHARS);
  const parts = Math.min(MAX_PARTS, Math.max(1, Math.ceil(diffChars / MAX_DIFF_CHARS)));
  const reviewed = Math.min(diffChars, MAX_DIFF_CHARS * MAX_PARTS);
  const base = ((BASELINE_PROMPT.length + VERIFY_PROMPT.length) * parts + reviewed * 2 + 2_000 + diff) / 4;
  const second = (BASELINE_PROMPT.length + DEFINITIONS_ADDENDUM.length + diff) / 4;
  const low = withContext ? base + second + 2_000 / 4 : base;
  const high = withContext ? base + second + DEFINITIONS_MAX_CHARS / 4 : base;
  const extraOut = parts - 1;
  return { lowUsd: estimateCost(prices, low, (withContext ? 4_000 : 2_500) + extraOut * 2_000), highUsd: estimateCost(prices, high * 1.2, (withContext ? 28_000 : 16_000) + extraOut * 14_000) };
}
