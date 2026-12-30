import {
  DEFINITIONS_ADDENDUM,
  assessRisk,
  changedSymbols,
  isSecretPath,
  isSkippablePath,
  parseUnifiedDiff,
  extractIssueRefs,
  issueRefLabel,
  redactSecrets,
  restrictDiff,
  RULE_FILES as HOST_RULE_FILES,
  selectSpecialists,
  splitDiffByFile,
  type Category,
  type ChangedSymbol,
  type Depth,
  type DiffFile,
  type RiskTier,
  type SkippedFile,
} from '@repospector/core';
import type { GitRepo, Head } from './git.js';
import { buildPages } from './pack.js';
import { repoDefinitions, type DefinitionsDeps, type PlanDefinitions } from './repo-definitions.js';
import type { ReviewSource } from './review-source.js';
import { RevisionSource } from './source.js';

/** Upper bound on diff text handed to agents; files past it are listed as not reviewed. */
export const MAX_PACK_CHARS = 150_000;
const MAX_RULES_CHARS = 20_000;
const MAX_UNTRACKED = 300;
const RULE_FILES: readonly string[] = HOST_RULE_FILES;
export const UNREADABLE = 'unreadable (binary or over 2 MB)';

export interface PlannedFile {
  readonly path: string;
  readonly status: DiffFile['status'];
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface ReviewPlan {
  readonly baseSha: string;
  readonly head: Head;
  readonly tier: RiskTier;
  readonly reasons: string[];
  readonly specialists: Category[];
  /** Files actually in the context pack and readable. Nothing else is called reviewed. */
  readonly files: PlannedFile[];
  readonly skipped: SkippedFile[];
  /** Files left out of the context pack because of size limits. */
  readonly notIncluded: string[];
  /** Reviewed files known only from their diff hunks (too large to provide whole); absent when none. */
  readonly diffOnly?: string[];
  /** The context pack in pages that fit an agent's tool-result limit (diff, then definitions, then rules). */
  readonly contextPages: string[];
  /** Functions, classes and fields the reviewed diff defines, changes or removes: lookup targets for get_context. */
  readonly changedSymbols: ChangedSymbol[];
  /** Definitions of what the diff calls, put in the context pack (absent when not looked up). */
  readonly definitions?: PlanDefinitions;
  readonly source: ReviewSource;
  /** Set for a pull/merge request fetched through the agent's GitHub/GitLab MCP tools. */
  readonly remote?: { readonly url: string; readonly diff: string } | undefined;
  /** The diff of the files in the pack (server-side only: check results are matched against it). */
  readonly reviewedDiff: string;
  /** Re-review: only files changed since this commit were reviewed. */
  readonly incremental?: { readonly since: string; readonly files: string[] } | undefined;
  /** Issue and ticket references (#12, owner/repo#12, ABC-123) in the title, description, branch or commits: fetch them and call provide_issues. */
  readonly ticketRefs: string[];
  /** What the review pipeline reads besides the diff (server-side only, never returned to the agent). */
  readonly inputs: PipelineInputs;
}

export interface PipelineInputs {
  /** Pull request title, or the newest commit subject of a local review. */
  readonly title: string;
  /** Pull request description (untrusted); empty for a local review. */
  readonly description: string;
  /** Team rules as they are in the reviewed revision. */
  readonly rules: { readonly text: string; readonly files: string[] };
  /** Code of what the diff calls, from other files; empty when none was found or looked up. */
  readonly definitionsText: string;
}

function untrackedDiff(path: string, lines: readonly string[]): string {
  const body = lines.map((l) => `+${l}`).join('\n');
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

export async function readRules(source: ReviewSource): Promise<{ text: string; files: string[] }> {
  await source.preload(RULE_FILES);
  const found = RULE_FILES.flatMap((p) => {
    const lines = source.lines(p);
    return lines ? [{ path: p, text: `--- ${p} ---\n${lines.join('\n')}` }] : [];
  });
  return { text: found.map((f) => f.text).join('\n\n').slice(0, MAX_RULES_CHARS), files: found.map((f) => f.path) };
}

/**
 * Untracked files become added-file diffs. Lockfile, generated and secret paths are skipped
 * without being read; unreadable ones are reported; past the cap they are listed as not included.
 */
async function collectUntracked(repo: GitRepo, source: RevisionSource, skipped: SkippedFile[], notIncluded: string[]): Promise<string> {
  const candidates: string[] = [];
  for (const p of await repo.untrackedFiles()) {
    if (isSecretPath(p)) skipped.push({ path: p, reason: 'possible secrets' });
    else if (isSkippablePath(p)) skipped.push({ path: p, reason: 'lockfile or generated' });
    else if (candidates.length >= MAX_UNTRACKED) notIncluded.push(p);
    else candidates.push(p);
  }
  await source.preload(candidates);
  let diff = '';
  for (const p of candidates) {
    const lines = source.lines(p);
    if (!lines) skipped.push({ path: p, reason: UNREADABLE });
    else if (lines.length > 0) diff += untrackedDiff(p, lines);
  }
  return diff;
}

export interface PlanInput {
  readonly baseSha: string;
  readonly head: Head;
  readonly rawDiff: string;
  readonly source: ReviewSource;
  readonly depth: Depth;
  readonly skipped?: SkippedFile[];
  readonly notIncluded?: string[];
  /** Definitions of what the reviewed diff calls, from the rest of the repository. */
  readonly definitions?: (reviewedDiff: string) => Promise<{ text: string; summary: PlanDefinitions } | undefined>;
  readonly remote?: ReviewPlan['remote'];
  /** Review only these files (changed since an earlier reviewed commit). */
  readonly onlyFiles?: { readonly since: string; readonly files: ReadonlySet<string> } | undefined;
  /** Title, description, branch name or commit subjects, searched for issue references. */
  readonly refText?: string | undefined;
  /** Host for issue URLs in refText (github.com, gitlab.example.com). */
  readonly refHost?: string | undefined;
  /** Changed files known only from their diff hunks (too large for the agent to provide whole). */
  readonly diffOnly?: readonly string[] | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
}

const DEFINITIONS_PREFACE = DEFINITIONS_ADDENDUM.replace('<definitions>', 'The repository content of kind "definitions"');

type Risk = ReturnType<typeof assessRisk>;

interface Included {
  readonly file: DiffFile;
  readonly chunk: string;
}

/** The reviewable files that can be read and fit the pack; the others are recorded in skipped or notIncluded. */
async function fitFiles(rawDiff: string, parsed: readonly DiffFile[], risk: Risk, source: ReviewSource, skipped: SkippedFile[], notIncluded: string[]): Promise<Included[]> {
  const chunks = splitDiffByFile(rawDiff);
  await source.preload(risk.reviewable.map((f) => f.path));
  const included: Included[] = [];
  let size = 0;
  for (const file of risk.reviewable) {
    const chunk = chunks[parsed.indexOf(file)] ?? '';
    if (source.lineCount(file.path) === undefined) skipped.push({ path: file.path, reason: UNREADABLE });
    else if (size + chunk.length > MAX_PACK_CHARS) notIncluded.push(file.path);
    else {
      included.push({ file, chunk });
      size += chunk.length;
    }
  }
  return included;
}

/** The paged context pack: the diff, then the definitions, then the team rules. */
function packPages(included: readonly Included[], diffOnly: readonly string[], definitions: string, rules: string): string[] {
  const diffPreface = diffOnly.length
    ? `Reviewed from the diff only (too large to provide whole): ${diffOnly.join(', ')}. Only the lines their hunks show are known; cite only those lines, and read the rest of these files at the head commit yourself if you need it.`
    : undefined;
  return buildPages([
    { kind: 'diff', parts: included.map((i) => redactSecrets(i.chunk)), preface: diffPreface },
    ...(definitions ? [{ kind: 'definitions', parts: definitions.split(/(?=^### )/m), preface: DEFINITIONS_PREFACE }] : []),
    ...(rules ? [{ kind: 'team-rules', parts: [redactSecrets(rules)] }] : []),
  ]);
}

function pipelineInputs(input: PlanInput, rules: { text: string; files: string[] }, definitionsText: string): PipelineInputs {
  return { title: (input.title ?? '').slice(0, 500), description: input.description ?? '', rules: { text: redactSecrets(rules.text), files: rules.files }, definitionsText };
}

const plannedFile = ({ file: f }: Included): PlannedFile => ({ path: f.path, status: f.status, addedLines: f.addedLines.length, removedLines: f.removedCount });

/** Shared by local and remote reviews: risk, the files that fit, the paged context pack, specialists. */
export async function assemblePlan(input: PlanInput): Promise<ReviewPlan> {
  const skipped = [...(input.skipped ?? [])];
  const notIncluded = [...(input.notIncluded ?? [])];
  const rawDiff = input.onlyFiles ? restrictDiff(input.rawDiff, input.onlyFiles.files) : input.rawDiff;
  const parsed = parseUnifiedDiff(rawDiff);
  const risk = assessRisk(parsed);
  skipped.push(...risk.skipped);
  const included = await fitFiles(rawDiff, parsed, risk, input.source, skipped, notIncluded);
  const rules = await readRules(input.source);
  const reviewed = included.map((i) => i.chunk).join('');
  const defs = input.definitions && included.length ? await input.definitions(reviewed) : undefined;
  const diffOnly = included.map((i) => i.file.path).filter((p) => input.diffOnly?.includes(p));
  // Tier from what is actually reviewed, so unreadable or excluded files do not inflate it.
  const tier = included.length === 0 ? 'skip' : risk.tier;
  return {
    baseSha: input.baseSha,
    head: input.head,
    tier,
    reasons: risk.reasons,
    specialists: selectSpecialists({ tier, depth: input.depth, hasRules: rules.text.length > 0, hasIssue: false }),
    files: included.map(plannedFile),
    skipped,
    notIncluded,
    ...(diffOnly.length ? { diffOnly } : {}),
    contextPages: packPages(included, diffOnly, defs?.text ?? '', rules.text),
    changedSymbols: changedSymbols(reviewed),
    ...(defs ? { definitions: defs.summary } : {}),
    source: input.source,
    ...(input.remote ? { remote: input.remote } : {}),
    reviewedDiff: reviewed,
    ...(input.onlyFiles ? { incremental: { since: input.onlyFiles.since, files: [...input.onlyFiles.files].sort() } } : {}),
    ticketRefs: extractIssueRefs(input.refText ?? '', input.refHost ?? 'github.com').map(issueRefLabel),
    inputs: pipelineInputs(input, rules, defs?.text ?? ''),
  };
}

/** A local review: head against base in this clone. Pass `lookup` to add definitions from the code graph. */
export async function buildPlan(repo: GitRepo, base: string | undefined, head: Head, depth: Depth, lookup?: Pick<DefinitionsDeps, 'graph' | 'waitMs'>, since?: string): Promise<ReviewPlan> {
  const headSha = head === 'worktree' ? head : await repo.resolveCommit(head);
  const baseSha = base ? await repo.resolveCommit(base) : await repo.defaultBase(headSha === 'worktree' ? 'HEAD' : headSha);
  const source = new RevisionSource(repo, headSha);
  const skipped: SkippedFile[] = [];
  const notIncluded: string[] = [];
  let rawDiff = await repo.diff(baseSha, headSha);
  if (headSha === 'worktree') rawDiff += await collectUntracked(repo, source, skipped, notIncluded);
  const sinceSha = since ? await repo.resolveCommit(since) : undefined;
  const onlyFiles = sinceSha ? { since: sinceSha, files: await repo.changedPaths(sinceSha, headSha) } : undefined;
  return assemblePlan({
    ...(onlyFiles ? { onlyFiles } : {}),
    refText: await repo.refText(baseSha, headSha),
    title: await repo.newestSubject(baseSha, headSha),
    baseSha,
    head: headSha,
    rawDiff,
    source,
    depth,
    skipped,
    notIncluded,
    ...(lookup ? { definitions: (reviewed: string) => repoDefinitions(reviewed, { repo, head: headSha, source, ...lookup }) } : {}),
  });
}
