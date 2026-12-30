import {
  buildRequirementsPrompt,
  buildRulesPrompt,
  buildSummaryPrompt,
  carryOver,
  checksLine,
  corroboratingDiagnostics,
  corroborations,
  toolBacked,
  diagnosticFingerprint,
  diffPaths,
  issuesText,
  onChangedLines,
  parseBaselineReply,
  parseSummary,
  redactSecrets,
  restrictDiff,
  type BaselineFinding,
  type CiCheck,
  type PrSummary,
} from '@repospector/core';
import type { Effort } from './model.js';
import type { PrExtras, ReviewFinding, RunRecord } from './run-types.js';

/**
 * The passes beside the measured review: walkthrough, team rules, linked issues, CI results, and
 * re-review of only what changed. Each is optional and fails alone: a failure becomes a note and the
 * measured review still stands.
 */
export type Call = (prompt: string, effort: Effort) => Promise<string>;

/** Rules and issue texts kept on the run while it is in progress (for resume); names and CI results stay. */
export function extrasRecord(x: PrExtras): NonNullable<RunRecord<unknown>['extras']> {
  return {
    rulesText: x.rules.text ? redactSecrets(x.rules.text) : undefined,
    rulesFiles: x.rules.files,
    ...(x.rules.from ? { rulesFrom: x.rules.from } : {}),
    issuesText: x.issues.length ? issuesText(x.issues) : undefined,
    issueRefs: x.issues.map((i) => i.ref),
    ticketKeys: x.ticketKeys,
    checks: x.checks,
  };
}

/**
 * A findings pass that fails alone: an unreadable reply or a failed call becomes a note and null.
 * Null, not an empty list: "found nothing" and "did not run" must stay different, so the result
 * never says a check was done when it was not, and a resumed run tries it again.
 */
export async function findingsPass(call: Call, prompt: string, what: string, notes: string[]): Promise<readonly BaselineFinding[] | null> {
  try {
    const r = parseBaselineReply(await call(prompt, 'medium'));
    if (!r) notes.push(`The ${what} reply could not be read, so that check is missing from this review.`);
    return r;
  } catch (e) {
    notes.push(`The ${what} did not run (${(e as Error).message}).`);
    return null;
  }
}

/** The walkthrough; null when the call failed or the reply was unreadable (the review does not depend on it). */
export async function summaryPass(call: Call, title: string, diff: string): Promise<PrSummary | null> {
  try {
    return parseSummary(await call(buildSummaryPrompt(title, diff), 'low'));
  } catch {
    return null;
  }
}

export const RULES_CHECK = 'team-rules check';
export const ISSUES_CHECK = 'linked-issue check';

export const rulesPass = (call: Call, title: string, diff: string, rules: string, notes: string[]): Promise<readonly BaselineFinding[] | null> =>
  findingsPass(call, buildRulesPrompt(title, diff, rules), RULES_CHECK, notes);

export const requirementsPass = (call: Call, title: string, diff: string, issues: string, notes: string[]): Promise<readonly BaselineFinding[] | null> =>
  findingsPass(call, buildRequirementsPrompt(title, diff, issues), ISSUES_CHECK, notes);

const CI_CONFIDENCE = { error: 90, warning: 60, notice: 30 } as const;

/** CI problems on lines the pull request adds or changes, as findings (tool output, not model text). */
export function ciFindings(checks: readonly CiCheck[] | null | undefined, diff: string, startId: number): ReviewFinding[] {
  const diags = onChangedLines((checks ?? []).flatMap((c) => c.diagnostics), diff).slice(0, 50);
  return diags.map((d, i) => ({
    id: `f${startId + i}`,
    file: d.file,
    line: d.line,
    claim: `${d.source}: ${d.message}`,
    status: 'verified',
    confidence: CI_CONFIDENCE[d.level],
    impact: d.level === 'error' ? 'medium' : 'low',
    source: 'ci',
    fingerprint: diagnosticFingerprint(d),
    category: 'ci',
  }));
}

/** Notes about what the extra inputs covered, shown under "About this review". */
export function extrasNotes(run: RunRecord<unknown>, checksError?: string): string[] {
  const x = run.extras;
  const notes: string[] = [];
  if (!x) return notes;
  // "Checked" only for a pass that ran: a failed pass left its own note and no result.
  if (x.rulesFiles.length && run.rulesReview !== undefined) notes.push(`Checked against the team rules in ${x.rulesFiles.join(', ')} (${x.rulesFrom === 'reviewed' ? 'as they are in the reviewed revision' : 'from the pull request base'}).`);
  if (x.issueRefs.length && run.requirementsReview !== undefined) notes.push(`Checked against the linked issue${x.issueRefs.length === 1 ? '' : 's'} ${x.issueRefs.join(', ')}.`);
  if (x.ticketKeys.length) notes.push(`Mentions ${x.ticketKeys.join(', ')}; tickets outside GitHub/GitLab are not read by the extension.`);
  if (x.checks) notes.push(checksLine(x.checks));
  else if (checksError) notes.push(`CI results were not read (${checksError}).`);
  return notes;
}

export interface Incremental {
  readonly diff: string;
  readonly carried: ReviewFinding[];
  readonly files: number;
}

/**
 * Re-review: the PR diff restricted to files changed since the previous reviewed head, and the
 * previous findings in other files that are still part of the pull request.
 */
export function incrementalReview(fullDiff: string, changed: readonly string[], previous: readonly ReviewFinding[]): Incremental {
  const set = new Set(changed);
  const diff = restrictDiff(fullDiff, set);
  const carried = carryOver(previous, set, diffPaths(fullDiff)).map((f) => ({ ...f, carried: true as const, id: `p${f.id}` }));
  return { diff, carried, files: diffPaths(diff).size };
}

/** Tags model findings that have a tool report at the same place (same file, within two lines). Position only: tool text never reaches a model. */
export function corroborate(findings: readonly ReviewFinding[], checks: readonly CiCheck[] | null | undefined, diff: string): ReviewFinding[] {
  const diagnostics = corroboratingDiagnostics(checks, diff);
  if (diagnostics.length === 0) return [...findings];
  const found = corroborations(findings, diagnostics);
  return findings.map((f, i) => (found[i] ? { ...f, corroboration: found[i] } : f));
}

/** Tool-backed findings (verified, scored 70+, a tool report at the same place) come first, in their existing order; nothing else moves. */
export function toolBackedFirst<T extends Pick<ReviewFinding, 'status' | 'confidence' | 'corroboration'>>(findings: readonly T[]): T[] {
  return [...findings.filter(toolBacked), ...findings.filter((f) => !toolBacked(f))];
}
