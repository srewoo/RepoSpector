import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;
export const writeJson = (p: string, v: unknown): void => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
export const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 12);

export interface SameRun {
  /** Manifest fields that decide what a stored result means. */
  readonly keys: readonly string[];
  /** What an older manifest without a field was run with. A field with no default must be there. */
  readonly defaults?: Readonly<Record<string, unknown>>;
  /** The file of stored results: with it present and no manifest, what made it cannot be known. */
  readonly cache: string;
}

/**
 * A resumed run reuses stored results, so it must be asked the same way: never mix prompts or models
 * in one run. Call before any model call and before the manifest is written.
 */
export function assertSameRun(runDir: string, next: Readonly<Record<string, unknown>>, same: SameRun): void {
  const path = join(runDir, 'manifest.json');
  if (!existsSync(path)) {
    if (existsSync(join(runDir, same.cache))) throw new Error(`${runDir} has ${same.cache} but no manifest.json, so what made it is unknown; use a new --run dir`);
    return;
  }
  const prev = readJson<Record<string, unknown>>(path);
  const changed = same.keys.filter((k) => JSON.stringify(prev[k] ?? same.defaults?.[k]) !== JSON.stringify(next[k]));
  if (changed.length) throw new Error(`${runDir} was made with a different ${changed.join(', ')}; use a new --run dir`);
}
