import { buildFixPrompt, isSecretPath, parseFix, redactSecrets } from '@repospector/core';
import { estimateCost, type ModelChoice } from './model.js';
import type { ModelProvider } from './model.js';
import type { ReviewFinding, RunRecord } from './run-types.js';

export interface FixDeps {
  readonly provider: ModelProvider;
  readonly prices?: ModelChoice | null | undefined;
  /** The file's text at a commit, from the git host. */
  readonly fileAt: (path: string, sha: string) => Promise<string>;
  readonly save: (run: RunRecord) => Promise<void>;
  /**
   * The stored record as it is now. The model call takes a while, and the record can change during
   * it (a post, another fix): the result is merged into the current record, not the one read before the call.
   */
  readonly current?: (() => Promise<RunRecord | undefined>) | undefined;
}

/**
 * Suggests a fix for one finding of a finished review, on request: reads the file at the reviewed
 * commit, asks the model for the smallest change to the lines around the finding, and stores it on
 * the finding (or why there is none). One model call; its cost is added to the run.
 */
export async function suggestFix(run: RunRecord, findingId: string, d: FixDeps): Promise<RunRecord> {
  const finding = run.findings?.find((f) => f.id === findingId);
  if (!finding || !run.headSha) return run;
  const update = async (patch: Partial<ReviewFinding>, spent?: { readonly inputTokens: number; readonly outputTokens: number }): Promise<RunRecord> => {
    const base = (await d.current?.()) ?? run;
    // This call's tokens at this model's price, added to what the run cost so far. Unknown stays unknown.
    const money = spent ? { usage: { inputTokens: base.usage.inputTokens + spent.inputTokens, outputTokens: base.usage.outputTokens + spent.outputTokens }, costUsd: base.costUsd === null || !d.prices ? null : base.costUsd + estimateCost(d.prices, spent.inputTokens, spent.outputTokens) } : {};
    const next: RunRecord = { ...base, ...money, findings: (base.findings ?? []).map((f) => (f.id === findingId ? { ...f, ...patch } : f)), updatedAt: Date.now() };
    await d.save(next);
    return next;
  };
  // A file that is a secret as a whole is never sent to a model, for a fix either.
  if (isSecretPath(finding.file)) return update({ fixUnavailable: 'this file may hold secrets, so it is not sent to a model', fix: undefined });
  try {
    const content = redactSecrets(await d.fileAt(finding.file, run.headSha));
    const req = { file: finding.file, line: finding.line, claim: finding.claim, content };
    const r = await d.provider.complete({ prompt: buildFixPrompt(run.title ?? '', req), maxTokens: 6_000, effort: 'medium' });
    const fix = r.stop === 'refusal' ? { none: `${r.model} declined to suggest a change` } : parseFix(r.text, req);
    if (!fix) return await update({ fixUnavailable: 'the model reply could not be used as a change to these lines', fix: undefined }, r.usage);
    if ('none' in fix) return await update({ fixUnavailable: fix.none, fix: undefined }, r.usage);
    return await update({ fix, fixUnavailable: undefined }, r.usage);
  } catch (e) {
    return update({ fixUnavailable: `could not suggest a fix: ${(e as Error).message.slice(0, 160)}`, fix: undefined });
  }
}
