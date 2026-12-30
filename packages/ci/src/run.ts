import { fetchClient, hostFor, inHighTier, parseFeedbackJsonl, prDetails, type FeedbackEntry } from '@repospector/core';
import { newRun, runReview, type ReviewFinding, type RunRecord } from '@repospector/pipeline';
import { postFindings, type PostOutcome } from '@repospector/pipeline';
import { prExtras } from '@repospector/pipeline';
import { createProvider, PRESETS, type ModelChoice, type ModelProvider } from '@repospector/providers';
import { checksAtHead, checksFromFile, type HeadOf, type RunCommand } from './checks.js';
import type { CiConfig, CiProviderId, ModelRef } from './config.js';

/** The Balanced preset of each provider: the measured default (PLAN.md). */
export const DEFAULT_MODELS: Record<CiProviderId, string> = { anthropic: PRESETS.anthropic.balanced.model, openai: PRESETS.openai.balanced.model, gemini: PRESETS.gemini.balanced.model };

export interface CiDeps {
  readonly fetchImpl?: typeof fetch;
  /** For tests: stands in for the real providers. */
  readonly providerFor?: (ref: ModelRef) => ModelProvider;
  readonly now?: () => number;
  /** Where the checks run; default the current folder. */
  readonly cwd?: string;
  /** For tests: stand in for the shell and for git. */
  readonly runCommand?: RunCommand;
  readonly headOf?: HeadOf;
  /** For tests: stands in for reading the checks file. */
  readonly readFile?: (path: string) => string;
}

export interface CiResult {
  readonly run: RunRecord;
  /** Ids of the findings chosen for publishing, most likely first. */
  readonly chosen: readonly string[];
  /** Undefined on a dry run or when nothing was chosen. */
  readonly posted?: PostOutcome | undefined;
  /**
   * 0; with --fail-on, 2 when a verified finding is at least that bad, and 3 when the review could
   * not check everything (see `incomplete`): a gate that cannot tell must not pass.
   */
  readonly exitCode: 0 | 2 | 3;
  /** With --fail-on: why the review cannot vouch for the change. Empty when it was complete. */
  readonly incomplete: readonly string[];
}

const priceOf = (ref: ModelRef): ModelChoice | null => Object.values(PRESETS[ref.provider]).find((p) => p.model === ref.model) ?? null;
const IMPACT_RANK = { high: 2, medium: 1, low: 0 } as const;

/** Findings worth publishing without a person choosing: new in this review, not already shown by CI itself. */
export function chooseFindings(findings: readonly ReviewFinding[], post: CiConfig['post'], model?: string): ReviewFinding[] {
  return findings.filter((f) => !f.carried && f.source !== 'ci' && (post === 'all' || (f.status === 'verified' && (post === 'verified' || inHighTier(f, model)))));
}

const RULES_FEEDBACK = '.RepoSpector/feedback.jsonl';

/**
 * One review of the pull or merge request, with the pipeline the extension runs (measured review
 * pass, labelling verifier, team feedback), then a comment-only review with the chosen findings.
 * Never approves, requests changes or merges. Findings already on the request are not posted again.
 */
export async function runCi(config: CiConfig, deps: CiDeps = {}): Promise<CiResult> {
  const now = deps.now ?? Date.now;
  const provide = deps.providerFor ?? ((ref: ModelRef) => createProvider({ id: ref.provider, apiKey: ref.apiKey, model: ref.model, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) }));
  const api = fetchClient({ kind: config.target.kind, base: config.apiBase, token: config.hostToken, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  const host = hostFor(config.target, api);
  const fileAt = (path: string, sha: string): Promise<string> => host.fileAt(path, sha);
  const provider = provide(config.review);

  // The team's shared reactions, read at the pull request BASE like the rules: read at the head, a
  // pull request could add entries that demote its own findings and pass --fail-on.
  const head = await host.info();
  const feedback = await baseFeedback(fileAt, (await prDetails(config.target, api)).baseSha);

  const local = config.checksFrom
    ? checksFromFile(config.checksFrom, head.headSha, deps.readFile)
    : await checksAtHead(config.checks, head.headSha, deps.cwd ?? process.cwd(), deps.runCommand, deps.headOf);

  const reviewed = await runReview(newRun(`ci-${now()}`, config.target, provider, now()), {
    host,
    provider,
    prices: priceOf(config.review),
    ...(config.verifier ? { verifier: { provider: provide(config.verifier), prices: priceOf(config.verifier) } } : {}),
    feedback: feedback.entries,
    // The repository's own checks join the host's CI results: same evidence, produced here.
    extras: async (headSha: string) => {
      const x = await prExtras(config.target, api, fileAt, headSha);
      return local.results.length ? { ...x, checks: [...(x.checks ?? []), ...local.results] } : x;
    },
    save: async () => undefined,
    now,
  });
  if (reviewed.status !== 'done') throw new Error(reviewed.error?.message ?? 'the review did not finish');
  const extraNotes = [local.note, feedback.note].filter((n): n is string => n !== undefined);
  const run = extraNotes.length ? { ...reviewed, notes: [...reviewed.notes, ...extraNotes] } : reviewed;

  const chosen = chooseFindings(run.findings ?? [], config.post, run.verifiedBy ?? run.model);
  const need = config.failOn ? IMPACT_RANK[config.failOn] : null;
  const blocking = need !== null && (run.findings ?? []).some((f) => f.status === 'verified' && f.impact && IMPACT_RANK[f.impact] >= need);
  const incomplete = need === null ? [] : incompleteness(run);
  const exitCode = blocking ? 2 : incomplete.length ? 3 : 0;
  if (config.dryRun || chosen.length === 0) return { run, chosen: chosen.map((f) => f.id), exitCode, incomplete };
  const posted = await postFindings(run, chosen.map((f) => f.id), host, config.target.kind, { publish: true, maxInline: config.maxInline });
  return { run, chosen: chosen.map((f) => f.id), posted, exitCode, incomplete };
}

/** Feedback at the base commit. A repository without the file has none; a host error is said, not read as "none". */
async function baseFeedback(fileAt: (path: string, sha: string) => Promise<string>, baseSha: string): Promise<{ entries: FeedbackEntry[]; note?: string }> {
  if (!baseSha) return { entries: [], note: 'Team feedback was not read: the host did not give the base commit.' };
  try {
    return { entries: parseFeedbackJsonl(await fileAt(RULES_FEEDBACK, baseSha)) };
  } catch (e) {
    const status = (e as { status?: unknown }).status;
    return status === 404 ? { entries: [] } : { entries: [], note: `Team feedback was not read (${(e as Error).message.slice(0, 160)}), so findings your team rejected before may appear again.` };
  }
}

/** Why a gate cannot rely on this review: parts not reviewed or not checked, and findings nobody verified. */
function incompleteness(run: RunRecord): string[] {
  const unchecked = (run.findings ?? []).filter((f) => f.status === 'unchecked' && !f.carried).length;
  return [...(run.gaps ?? []), ...(unchecked > 0 && !(run.gaps ?? []).some((g) => g.includes('unchecked')) ? [`${unchecked} finding(s) were not checked by the verifier.`] : [])];
}

/** A short Markdown report for the job log or the Actions step summary. */
export function report(r: CiResult, config: CiConfig): string {
  const f = r.run.findings ?? [];
  const count = (s: ReviewFinding['status']): number => f.filter((x) => x.status === s).length;
  const lines = [
    `## RepoSpector review`,
    '',
    `${f.length} finding(s): ${count('verified')} verified, ${count('suspected')} suspected, ${count('unchecked')} not checked. Model: ${(r.run.modelsUsed ?? [r.run.model]).join(', ')}.${r.run.costUsd !== null ? ` Estimated cost: $${r.run.costUsd.toFixed(2)}.` : ''}`,
    `Publishing: ${config.post === 'high' ? 'high-confidence findings only (at or above the model\'s cutoff, or scored 70+ where a check also reported a problem)' : config.post === 'verified' ? 'verified findings' : 'all findings'}. Everything found is listed below.`,
    r.posted ? `Published ${r.posted.posted} inline comment(s), ${r.posted.inSummary} in the review body, ${r.posted.alreadyPosted.length} already there. ${r.posted.url}` : config.dryRun ? 'Dry run: nothing was published.' : 'Nothing to publish.',
    ...(r.posted?.failed.length ? [`The host refused ${r.posted.failed.length} inline comment(s), which are therefore not on the pull request: ${r.posted.failed.map((x) => `${x.findingId} (${x.error.replace(/\s+/g, ' ')})`).join('; ')}`] : []),
    ...(r.exitCode === 3 ? ['', `**--fail-on ${config.failOn}: failing the job (exit 3), because the review is incomplete and cannot show the change is clear:**`, ...r.incomplete.map((g) => `- ${g}`)] : []),
    '',
    ...f.map((x) => `- **${x.status}**${x.impact ? ` · ${x.impact} impact` : ''}${x.confidence !== undefined ? ` · ${x.confidence}/100` : ''}${x.corroboration ? ` · also flagged by ${x.corroboration.source}` : ''} · \`${x.file}:${x.line}\` ${x.claim.replace(/\s+/g, ' ')}`),
    ...(r.run.notes.length ? ['', 'Notes:', ...r.run.notes.map((n) => `- ${n}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
}
