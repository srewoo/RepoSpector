import { numbered, splitLines, type ReviewSource } from '../review-source.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Per review: bounds what an agent can make this process hold. */
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_FILES = 3000;

interface Stored {
  readonly lines: string[];
  /** True when the content matched the git blob id the host reported for it. */
  readonly verified: boolean;
  readonly bytes: number;
  /** Diff-only file: the line numbers whose text came from the diff hunks. Absent for whole files. */
  readonly known?: ReadonlySet<number>;
}

/** Lines of a diff-only file, numbered, with each run of lines not in the diff collapsed to one marker. */
function numberedPartial(lines: readonly string[], known: ReadonlySet<number>, start: number, end: number): string {
  const from = Math.max(1, start);
  const to = Math.min(lines.length, end);
  const out: string[] = [];
  let gapFrom = 0;
  for (let n = from; n <= to + 1; n++) {
    const isKnown = n <= to && known.has(n);
    if (n <= to && !isKnown) {
      if (!gapFrom) gapFrom = n;
      continue;
    }
    if (gapFrom) out.push(`… lines ${gapFrom}-${n - 1} not provided (file reviewed from its diff only) …`);
    gapFrom = 0;
    if (isKnown) out.push(`${n}: ${lines[n - 1] ?? ''}`);
  }
  return out.join('\n');
}

/** File lines at the PR head, as provided by the agent from its GitHub/GitLab MCP tools. */
export class MemorySource implements ReviewSource {
  private readonly files = new Map<string, Stored>();
  private total = 0;

  async preload(_paths: Iterable<string>): Promise<void> {
    // Nothing to load: only files the agent provided exist here.
  }

  /**
   * Stores a file; returns a reason when it cannot. A file is never replaced: findings and verdicts
   * already checked against its lines must keep meaning the same code.
   */
  set(path: string, text: string, verified: boolean, bytes: number): string | null {
    if (this.files.has(path)) return 'already provided (files cannot be replaced within a review)';
    if (this.files.size >= MAX_FILES) return `more than ${MAX_FILES} files in one review`;
    if (this.total + bytes > MAX_TOTAL_BYTES) return `more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB in one review`;
    this.total += bytes;
    this.files.set(path, { lines: splitLines(text), verified, bytes });
    return null;
  }

  /**
   * Stores a file too large to provide whole, from the lines its diff hunks show (new-side line
   * number to text). Lines in between are unknown: they read as empty and findings cannot cite them.
   */
  setPartial(path: string, known: ReadonlyMap<number, string>): string | null {
    if (this.files.has(path)) return 'already provided (files cannot be replaced within a review)';
    if (this.files.size >= MAX_FILES) return `more than ${MAX_FILES} files in one review`;
    if (known.size === 0) return 'its diff shows no lines at the head commit';
    let last = 0;
    for (const n of known.keys()) if (n > last) last = n;
    const lines: string[] = new Array<string>(last).fill('');
    let bytes = 0;
    for (const [n, text] of known) {
      lines[n - 1] = text;
      bytes += text.length + 1;
    }
    if (this.total + bytes > MAX_TOTAL_BYTES) return `more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB in one review`;
    this.total += bytes;
    this.files.set(path, { lines, verified: false, bytes, known: new Set(known.keys()) });
    return null;
  }

  /** Drops every file (the pull request head moved); returns how many there were. */
  clear(): number {
    const count = this.files.size;
    this.files.clear();
    this.total = 0;
    return count;
  }

  /** True for a file stored from its diff hunks only (setPartial). */
  isPartial(path: string): boolean {
    return this.files.get(path)?.known !== undefined;
  }

  firstUnknownLine(path: string, start: number, end: number): number | undefined {
    const known = this.files.get(path)?.known;
    if (!known) return undefined;
    for (let n = start; n <= end; n++) if (!known.has(n)) return n;
    return undefined;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  isVerified(path: string): boolean {
    return this.files.get(path)?.verified === true;
  }

  paths(): string[] {
    return [...this.files.keys()];
  }

  lineCount(path: string): number | undefined {
    return this.files.get(path)?.lines.length;
  }

  lines(path: string): readonly string[] | undefined {
    return this.files.get(path)?.lines;
  }

  snippet(path: string, start: number, end: number): string {
    const f = this.files.get(path);
    if (!f) return '';
    return f.known ? numberedPartial(f.lines, f.known, start, end) : numbered(f.lines, start, end);
  }
}
