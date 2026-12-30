import { MAX_DIFF_CHARS, parseUnifiedDiff, splitDiffByFile, type BaselineFinding } from '@repospector/core';

/** Most parts one review reads; a diff beyond this is reported as partly reviewed. */
export const MAX_PARTS = 8;

export interface DiffParts {
  /** One entry when the diff fits a single prompt (the measured path); whole files per part otherwise. */
  readonly parts: string[];
  /** Files larger than a whole part: only their beginning was reviewed. */
  readonly cutFiles: string[];
  /** Files past the part cap: not reviewed. */
  readonly droppedFiles: string[];
}

const pathOf = (fileDiff: string): string => parseUnifiedDiff(fileDiff)[0]?.path ?? '(unknown file)';

/**
 * Splits a diff that does not fit one prompt into parts of whole files, in order. A diff that fits
 * is returned untouched, so normal pull requests are reviewed exactly as measured.
 */
export function splitForReview(diff: string, max: number = MAX_DIFF_CHARS, maxParts: number = MAX_PARTS): DiffParts {
  if (diff.length <= max) return { parts: [diff], cutFiles: [], droppedFiles: [] };
  const parts: string[] = [];
  const cutFiles: string[] = [];
  const droppedFiles: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current) parts.push(current);
    current = '';
  };
  for (const f of splitDiffByFile(diff)) {
    if (current.length + f.length > max) flush();
    if (parts.length >= maxParts) {
      droppedFiles.push(pathOf(f));
      continue;
    }
    if (f.length > max) {
      cutFiles.push(pathOf(f));
      parts.push(f.slice(0, max));
    } else current += f;
  }
  if (parts.length < maxParts) flush();
  else if (current) droppedFiles.push(...parseUnifiedDiff(current).map((x) => x.path));
  return { parts, cutFiles, droppedFiles };
}

/** Which part holds a file; a file in no part (a finding outside the diff) goes with the first. */
export function partIndexFor(parts: readonly string[]): (file: string) => number {
  const where = new Map<string, number>();
  parts.forEach((p, i) => {
    for (const f of parseUnifiedDiff(p)) if (!where.has(f.path)) where.set(f.path, i);
  });
  return (file) => where.get(file) ?? 0;
}

export type LocationProblem = 'file-not-in-diff' | 'line-not-in-diff';
export type AnchoredFinding = BaselineFinding & { readonly location?: LocationProblem };

/** The diff's path a model most likely meant: exact, then without a/ b/ ./ or a leading slash, then a unique partial match. */
function resolvePath(file: string, paths: readonly string[]): string | null {
  if (paths.includes(file)) return file;
  const bare = file.replace(/^(?:[ab]\/|\.\/|\/+)/, '');
  if (paths.includes(bare)) return bare;
  const partial = paths.filter((p) => p.endsWith(`/${bare}`) || bare.endsWith(`/${p}`));
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

/**
 * Checks each finding's place against the diff. Paths the model wrote slightly differently are
 * repaired, so markers and inline comments land. A finding whose file or line is not in the diff is
 * flagged, never dropped: it can be a real defect in code the change affects.
 */
export function anchorFindings(findings: readonly BaselineFinding[], diff: string): AnchoredFinding[] {
  const files = parseUnifiedDiff(diff);
  const paths = files.map((f) => f.path);
  return findings.map((f) => {
    const path = resolvePath(f.file, paths);
    if (path === null) return { ...f, location: 'file-not-in-diff' as const };
    const hunks = files.find((x) => x.path === path)?.hunks ?? [];
    const inHunk = hunks.some((h) => f.line >= h.newStart && f.line < h.newStart + Math.max(h.newLines, 1));
    return inHunk ? { ...f, file: path } : { ...f, file: path, location: 'line-not-in-diff' as const };
  });
}
