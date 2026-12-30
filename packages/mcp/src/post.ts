import { buildPostPlan, postableHunks, summaryMarkdown, type PostableFinding, type PostOptions, type PostPlan, type ReviewTarget } from '@repospector/core';
import { checkSummary } from './checks.js';
import { finalFindings, finalSummary } from './final.js';
import { cliUnavailable, handoff, requireCli, type Via } from './handoff.js';
import type { GitRepo } from './git.js';
import { hostFor, HostError, parseReviewUrl, type CliRunner } from './hosts/index.js';
import type { StoredRun } from './store.js';

export interface PostArgs {
  readonly url: string;
  readonly findingIds?: readonly string[] | undefined;
  readonly includeSuspected?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  /** auto (default): gh/glab if logged in, else hand the draft to the agent's GitHub/GitLab MCP. */
  readonly via?: Via | undefined;
  /** Inline comment cap (default 15, most likely first); the rest are listed in the review body. */
  readonly maxInline?: number | undefined;
}

/**
 * The previews returned in this server session: run and target to the finding ids shown. A real post
 * is accepted only for findings the user could have seen in one.
 */
export type Previews = Map<string, Set<string>>;

type CheckDiag = NonNullable<StoredRun['checks']>['diagnostics'][number];

/** A submitted check result: tool output no verifier looked at, so it is "unchecked". */
const fromDiagnostic = (d: CheckDiag): PostableFinding => ({ id: d.id, fingerprint: d.fingerprint, file: d.file, startLine: d.line, endLine: d.line, claim: `${d.source}: ${d.message}`, status: 'unchecked', tags: ['tool output', d.level] });

/** Findings (f…) and check problems on changed lines (c…) to post; default: verified findings, most severe first. */
function select(entry: StoredRun, args: PostArgs): PostableFinding[] {
  const kept = finalFindings(entry);
  if (!kept) throw new HostError('finish the review before posting (review_step until its status is "done", or finalize in the specialist-subagent flow)');
  if (args.findingIds?.length) {
    const byId = new Map<string, PostableFinding>([...kept.map((f) => [f.id, f.postable] as const), ...(entry.checks?.diagnostics ?? []).map((d) => [d.id, fromDiagnostic(d)] as const)]);
    const unknown = args.findingIds.filter((id) => !byId.has(id));
    if (unknown.length) throw new HostError(`unknown finding id(s) for this run: ${unknown.join(', ')}`);
    return args.findingIds.map((id) => byId.get(id) as PostableFinding);
  }
  return kept.filter((f) => f.status === 'verified' || args.includeSuspected === true).map((f) => f.postable);
}

function postOptions(entry: StoredRun, kind: 'github' | 'gitlab', args: PostArgs): PostOptions {
  return {
    flavor: kind,
    ...(args.maxInline !== undefined ? { maxInline: args.maxInline } : {}),
    ...(finalSummary(entry) ? { walkthrough: summaryMarkdown(finalSummary(entry) as NonNullable<ReturnType<typeof finalSummary>>) } : {}),
    ...(entry.checks ? { extra: [checkSummary(entry.checks.results)] } : {}),
  };
}

/** The commit whose lines the findings refer to; for a working-tree review, HEAD if no reviewed file changed. */
async function reviewedCommit(repo: GitRepo | undefined, entry: StoredRun): Promise<string> {
  if (entry.plan.head !== 'worktree') return entry.plan.head;
  if (!repo) throw new HostError('no local repository for this review');
  const dirty = await repo.dirtyPaths();
  const changed = entry.plan.files.map((f) => f.path).filter((p) => dirty.has(p));
  if (changed.length) {
    throw new HostError(`the review covered uncommitted changes (${changed.slice(0, 5).join(', ')}); commit and push them, then run plan_review again before posting, so comment lines match the pull request`);
  }
  return repo.resolveCommit('HEAD');
}

function assertHead(head: string, commit: string): void {
  if (head !== commit) {
    throw new HostError(`the pull request head ${head.slice(0, 12)} is not the reviewed commit ${commit.slice(0, 12)}; push the reviewed commit, or run plan_review with head set to the pull request head, then post again`);
  }
}

/** For a handoff: compares the heads when the server can read the pull request's, else says it did not. */
async function headCheck(entry: StoredRun, target: ReviewTarget, run: CliRunner, commit: string, cliMissing: boolean): Promise<string> {
  const unchecked = (why: string): string => `not checked: ${why}. Confirm the pull request head is ${commit.slice(0, 12)} before posting.`;
  if (entry.plan.remote) return unchecked('this server does not read the pull request; the review used the head your MCP tools provided');
  if (cliMissing || (await cliUnavailable(target, run))) return unchecked('the server cannot read the pull request head without a gh/glab login');
  let head: string;
  try {
    head = (await hostFor(target, run).info()).headSha;
  } catch (e) {
    console.error('[repospector] could not read the pull request head:', (e as Error).message);
    return unchecked('the server could not read the pull request head');
  }
  assertHead(head, commit);
  return 'checked: the pull request head is the reviewed commit';
}

/** A review fetched through the agent's MCP tools may only be posted back to the same pull/merge request. */
function assertSameTarget(entry: StoredRun, url: string): void {
  if (!entry.plan.remote) return;
  const same = JSON.stringify(parseReviewUrl(entry.plan.remote.url)) === JSON.stringify(parseReviewUrl(url));
  if (!same) throw new HostError(`this review is of ${entry.plan.remote.url}; post it there, not to ${url}`);
}

function assertPreviewed(seen: Set<string> | undefined, findings: readonly PostableFinding[]): void {
  if (seen && findings.every((f) => seen.has(f.id))) return;
  throw new HostError('nothing was posted: first call post_review with the same runId, url and selection and dryRun: true, show that preview to the user, and call again with dryRun: false only after they confirm');
}

const wouldPost = (plan: PostPlan) => ({
  dryRun: true,
  wouldPost: { inline: plan.inline.map(({ findingId, path, line }) => ({ findingId, path, line })), inSummary: plan.inSummary, summary: plan.summary },
  next: 'Show this to the user. Post only if they confirm, by calling post_review again with dryRun: false.',
});

interface Selected {
  readonly entry: StoredRun;
  readonly args: PostArgs;
  readonly target: ReviewTarget;
  readonly findings: readonly PostableFinding[];
}

/** No host access: the draft is built from the diff of the reviewed commit; the agent posts it. */
async function viaAgent(repo: GitRepo | undefined, s: Selected, run: CliRunner, why: string, cliMissing: boolean) {
  const { entry, args, target, findings } = s;
  const commit = await reviewedCommit(repo, entry);
  const checked = await headCheck(entry, target, run, commit, cliMissing);
  const diff = entry.plan.remote?.diff ?? (repo ? await repo.diff(entry.plan.baseSha, commit) : '');
  const plan = buildPostPlan(findings, postableHunks(diff), new Set(), postOptions(entry, target.kind, args));
  const base = { target: args.url, selected: findings.length, via: 'agent', why, posted: 0, commitId: commit, headCheck: checked };
  return args.dryRun !== false ? { ...base, ...wouldPost(plan) } : { ...base, dryRun: false, ...handoff(target, plan, commit) };
}

async function viaCli(repo: GitRepo | undefined, s: Selected, run: CliRunner) {
  const { entry, args, target, findings } = s;
  const host = hostFor(target, run);
  const [commit, info] = await Promise.all([reviewedCommit(repo, entry), host.info()]);
  assertHead(info.headSha, commit);
  const plan = buildPostPlan(findings, await host.hunks(), await host.existingMarkers(), postOptions(entry, target.kind, args));
  const base = { target: args.url, selected: findings.length, alreadyPosted: plan.alreadyPosted };
  if (args.dryRun !== false) return { ...base, ...wouldPost(plan) };
  if (plan.inline.length === 0 && plan.inSummary.length === 0) return { ...base, dryRun: false, posted: 0, note: 'nothing new to post' };
  const res = await host.post(plan, info);
  return { ...base, dryRun: false, posted: res.posted, inSummary: plan.inSummary.length, failed: res.failed, url: res.url, note: target.kind === 'github' ? 'Posted as a pending review: only you can see it until you submit it on GitHub.' : 'Posted as draft notes: only you can see them until you publish them on GitLab.' };
}

/**
 * Posts selected findings as drafts (GitHub pending review, GitLab draft notes) on the PR/MR at
 * `url`, through the user's own gh or glab login or the agent's MCP tools. dryRun (the default)
 * returns a preview and posts nothing; a real post needs an earlier preview of the same run and
 * target. Findings already on the PR (by fingerprint marker) are skipped.
 */
export async function postReview(repo: GitRepo | undefined, entry: StoredRun, args: PostArgs, run: CliRunner, previews: Previews) {
  const findings = select(entry, args);
  const target = parseReviewUrl(args.url);
  assertSameTarget(entry, args.url);
  const key = JSON.stringify([entry.run.id, target]);
  if (args.dryRun === false) assertPreviewed(previews.get(key), findings);
  const selected = { entry, args, target, findings };
  // Reviews fetched through the agent's GitHub/GitLab MCP are posted back through it too.
  const via = args.via ?? (entry.plan.remote ? 'agent' : 'auto');
  if (via === 'cli') await requireCli(target, run);
  const unavailable = via === 'auto' ? await cliUnavailable(target, run) : null;
  const why = via === 'agent' ? (entry.plan.remote && !args.via ? 'reviews fetched through your GitHub/GitLab MCP are posted through it' : 'via "agent" was requested') : unavailable;
  const result = why ? await viaAgent(repo, selected, run, why, unavailable !== null) : await viaCli(repo, selected, run);
  if (args.dryRun !== false) previews.set(key, new Set([...(previews.get(key) ?? []), ...findings.map((f) => f.id)]));
  return result;
}
