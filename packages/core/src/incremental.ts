import { parseUnifiedDiff, splitDiffByFile } from './diff.js';
import { isSecretPath } from './untrusted.js';

/**
 * Re-review after new commits: review only the files that changed since the last reviewed commit,
 * using the pull request's own diff for them (so line numbers stay those of the PR head), and carry
 * the earlier findings in files that did not change.
 */
export function restrictDiff(diffText: string, paths: ReadonlySet<string>): string {
  const parsed = parseUnifiedDiff(diffText);
  return splitDiffByFile(diffText)
    .filter((_, i) => {
      const f = parsed[i];
      return f !== undefined && (paths.has(f.path) || paths.has(f.oldPath));
    })
    .join('');
}

export interface Carryable {
  readonly file: string;
}

/** Earlier findings in files the new commits did not touch; those in touched files are reviewed again. */
export function carryOver<T extends Carryable>(previous: readonly T[], changed: ReadonlySet<string>, stillInDiff: ReadonlySet<string>): T[] {
  return previous.filter((f) => !changed.has(f.file) && stillInDiff.has(f.file));
}

/** Paths of every file in a diff (new path; old path for deletions). */
export function diffPaths(diffText: string): Set<string> {
  return new Set(parseUnifiedDiff(diffText).flatMap((f) => [f.path, f.oldPath]));
}

/**
 * The diff without files whose whole content is likely secret (.env, private keys, credentials).
 * Every product calls this before a diff reaches a model: masking known token formats is not enough
 * for a file of passwords. A diff with no such file is returned unchanged.
 */
export function withoutSecretFiles(diffText: string): { readonly diff: string; readonly removed: string[] } {
  const parsed = parseUnifiedDiff(diffText);
  const secret = (i: number): boolean => {
    const f = parsed[i];
    return f !== undefined && (isSecretPath(f.path) || isSecretPath(f.oldPath));
  };
  const removed = parsed.filter((_, i) => secret(i)).map((f) => f.path);
  if (removed.length === 0) return { diff: diffText, removed };
  return { diff: splitDiffByFile(diffText).filter((_, i) => !secret(i)).join(''), removed };
}
