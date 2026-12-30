import { focusPrompt, isFocusArea, type FeedbackEntry } from '@repospector/core';
import type { EngineDeps, FocusPass, ModelProvider } from '@repospector/pipeline';
import type { StoredRun } from '../store.js';
import type { StoredPlan } from './persist.js';
import type { McpRecord, McpTarget } from './session.js';

/** The plan's specialists as focused passes. Logic is the plain review; rules and requirements have their own passes. */
export function focusPasses(plan: Pick<StoredPlan, 'specialists'>): FocusPass[] {
  return plan.specialists.filter(isFocusArea).map((area) => ({ area, instructions: focusPrompt(area) }));
}

/** What the passes beside the plain review will be, for the plan shown to the agent. */
export function passNames(plan: Pick<StoredPlan, 'specialists' | 'inputs'>, hasIssues: boolean): string[] {
  return ['review', ...(plan.inputs.definitionsText ? ['repository context'] : []), ...(plan.inputs.rules.text ? ['team rules'] : []), ...(hasIssues ? ['linked issues'] : []), ...focusPasses(plan).map((f) => f.area), 'walkthrough', 'verifier'];
}

/**
 * The pipeline's inputs for an MCP review. Everything was gathered at plan time (the diff, the
 * definitions of what it calls, the rules) or handed over by the agent (issues, check results), so
 * nothing here reaches outside the server; the only outside call is the model, which is the session's.
 */
export function engineDeps(entry: Pick<StoredRun, 'plan' | 'issues' | 'checks'>, feedback: readonly FeedbackEntry[], model: ModelProvider, save: (r: McpRecord) => Promise<void>): EngineDeps<McpTarget> {
  const plan = entry.plan;
  const { inputs, definitions } = plan;
  return {
    host: {
      info: async () => ({ headSha: plan.head, title: inputs.title, ...(inputs.description ? { description: inputs.description } : {}) }),
      diff: async () => plan.reviewedDiff,
    },
    provider: model,
    // The server cannot see which model the session runs or what it costs.
    prices: null,
    feedback,
    ...(definitions
      ? {
          repoContext: async () => {
            if (!inputs.definitionsText && definitions.indexedFiles === 0) throw new Error(definitions.note);
            return { text: inputs.definitionsText, definitions: definitions.used, indexedFiles: definitions.indexedFiles };
          },
        }
      : {}),
    extras: async () => ({ rules: { ...inputs.rules, from: 'reviewed' as const }, issues: entry.issues ?? [], ticketKeys: [], checks: entry.checks?.results ?? null }),
    focus: focusPasses(plan),
    save,
    now: () => Date.now(),
  };
}
