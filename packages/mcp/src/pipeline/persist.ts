import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CiCheck, LinkedIssue } from '@repospector/core';
import type { ReviewPlan } from '../plan.js';
import type { RememberedFindingT } from '../history.js';
import type { McpRecord } from './session.js';

/** The plan without what cannot be stored: the file source is rebuilt, the paged pack is not needed again. */
export type StoredPlan = Omit<ReviewPlan, 'source' | 'contextPages'>;

/** Everything needed to pick a review up again after the server restarts. */
export interface RunFile {
  readonly version: 1;
  readonly record: McpRecord;
  readonly plan: StoredPlan;
  readonly issues?: LinkedIssue[] | undefined;
  readonly checks?: CiCheck[] | undefined;
  readonly carried?: RememberedFindingT[] | undefined;
  readonly historyKey?: string | undefined;
}

const KEEP = 20;
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Reviews in progress and finished, one JSON file each under `<cache>/runs` (mode 0600; the newest
 * 20 are kept). While a review runs its file holds the redacted diff; a finished one holds findings only.
 */
export class RunFiles {
  private readonly dir: string;

  constructor(cacheDir: string) {
    this.dir = join(cacheDir, 'runs');
  }

  private path(id: string): string | undefined {
    return SAFE_ID.test(id) ? join(this.dir, `${id}.json`) : undefined;
  }

  save(file: RunFile): void {
    const path = this.path(file.record.id);
    if (!path) return;
    try {
      const isNew = !existsSync(path);
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
      renameSync(tmp, path);
      if (isNew) this.prune();
    } catch (e) {
      // A review must not fail because its checkpoint could not be written; it only loses resume.
      console.error('[repospector] could not store the run:', (e as Error).message);
    }
  }

  load(id: string): RunFile | undefined {
    const path = this.path(id);
    if (!path || !existsSync(path)) return undefined;
    try {
      const file = JSON.parse(readFileSync(path, 'utf8')) as Partial<RunFile>;
      const ok = file.version === 1 && file.record?.id === id && typeof file.plan?.baseSha === 'string' && Array.isArray(file.plan.files) && Array.isArray(file.record.notes);
      return ok ? (file as RunFile) : undefined;
    } catch {
      return undefined;
    }
  }

  private prune(): void {
    const files = readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, at: statSync(join(this.dir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { f } of files.slice(KEEP)) rmSync(join(this.dir, f), { force: true });
  }
}
