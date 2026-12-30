import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeFeedback, parseFeedbackJsonl, toFeedbackJsonl, type FeedbackEntry } from '@repospector/core';
import type { ReviewSource } from './review-source.js';

/** The team's shared feedback, committed in the repo. */
export const SHARED_FEEDBACK = '.RepoSpector/feedback.jsonl';

export class FeedbackError extends Error {}

/** Largest amount of a feedback file held in memory: thousands of entries. */
export const MAX_FEEDBACK_BYTES = 2 * 1024 * 1024;

/** The newest part of an append-only log, starting at a whole line. */
function readTail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_FEEDBACK_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** This user's reactions for one repo, kept on this machine only (mode 0600 in the cache dir). */
export class FeedbackLog {
  private constructor(private readonly path: string) {}

  static forRepo(root: string, cacheDir: string): FeedbackLog {
    const name = createHash('sha256').update(root).digest('hex').slice(0, 16);
    return new FeedbackLog(join(cacheDir, `feedback-${name}.jsonl`));
  }

  read(): FeedbackEntry[] {
    return existsSync(this.path) ? parseFeedbackJsonl(readTail(this.path)) : [];
  }

  append(entry: FeedbackEntry): void {
    mkdirSync(join(this.path, '..'), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, toFeedbackJsonl([entry]), { mode: 0o600 });
  }
}

/** Shared feedback at the reviewed revision; a missing or malformed file yields what parses. */
export async function sharedFeedback(source: ReviewSource): Promise<FeedbackEntry[]> {
  await source.preload([SHARED_FEEDBACK]);
  const lines = source.lines(SHARED_FEEDBACK);
  return lines ? parseFeedbackJsonl(lines.join('\n')) : [];
}

/** Refuses symlinks on the way, so the write cannot land outside the repo. */
function assertNotLinked(root: string): void {
  for (const p of [join(root, '.RepoSpector'), join(root, SHARED_FEEDBACK)]) {
    if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new FeedbackError(`${p.slice(root.length + 1)} is a symlink; refusing to write through it`);
  }
}

/**
 * Merges local reactions into the working tree's shared file, for the user to commit. Writes
 * only that one file, and only when something new is added.
 */
export function exportFeedback(root: string, local: readonly FeedbackEntry[]): { path: string; entries: number; added: number } {
  assertNotLinked(root);
  const file = join(root, SHARED_FEEDBACK);
  // The shared file is rewritten from what is read, so an oversize one is refused rather than cut.
  if (existsSync(file) && statSync(file).size > MAX_FEEDBACK_BYTES) throw new FeedbackError(`${SHARED_FEEDBACK} is over ${MAX_FEEDBACK_BYTES / 1024 / 1024} MB; trim it before exporting`);
  const existing = existsSync(file) ? parseFeedbackJsonl(readFileSync(file, 'utf8')) : [];
  const merged = mergeFeedback(existing, local);
  const added = merged.length - existing.length;
  if (added > 0) {
    mkdirSync(join(root, '.RepoSpector'), { recursive: true });
    writeFileSync(file, toFeedbackJsonl(merged));
  }
  return { path: SHARED_FEEDBACK, entries: merged.length, added };
}
