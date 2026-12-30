import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isSafeRepoPath, isSecretPath } from '@repospector/core';

/**
 * A repo-relative path whose content may be read: safe (no traversal, control characters or `.git`
 * segment) and not a secret file.
 */
export function isReadablePath(path: string): boolean {
  return isSafeRepoPath(path) && !isSecretPath(path);
}

/** `real` when it stays inside the repo and is not itself a secret or git file (where a link ended up). */
function contained(root: string, real: string): string | undefined {
  if (!real.startsWith(root + sep)) return undefined;
  return isReadablePath(real.slice(root.length + 1).split(sep).join('/')) ? real : undefined;
}

/**
 * The file to read for a worktree path, links followed; undefined when the path or its target may not
 * be read. Every read of the working tree goes through here. Here `root` must itself be a real path.
 */
export async function resolveReadable(root: string, path: string): Promise<string | undefined> {
  if (!isReadablePath(path)) return undefined;
  try {
    return contained(root, await realpath(join(root, path)));
  } catch {
    return undefined;
  }
}

export function resolveReadableSync(root: string, path: string): string | undefined {
  if (!isReadablePath(path)) return undefined;
  try {
    return contained(realpathSync(root), realpathSync(join(root, path)));
  } catch {
    return undefined;
  }
}
