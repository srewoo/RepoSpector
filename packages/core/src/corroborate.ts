import { onChangedLines, type CiCheck, type Diagnostic } from './checks.js';
import { MEDIUM_CONFIDENCE, tierOf } from './review/calibration.js';

/**
 * A signal for a finding that does not come from a model: a linter, type checker or test reported a
 * problem at the same place. Matching is by position only, in code, so tool output never reaches a
 * model prompt (it is untrusted text) and the measured prompts stay as they are.
 */
export interface Corroboration {
  /** The check or command that reported it, e.g. "tsc" or "CI: lint". */
  readonly source: string;
  readonly line: number;
  readonly message: string;
}

/** A tool's line and a reviewer's line count as the same place within this many lines. */
export const CORROBORATION_LINES = 2;

/**
 * Diagnostics that can back a finding: errors anywhere (a change can break code it did not touch),
 * warnings only on lines the diff adds or changes (older warnings were there before). Notices never.
 */
export function corroboratingDiagnostics(checks: readonly CiCheck[] | null | undefined, diff: string): Diagnostic[] {
  const all = (checks ?? []).flatMap((c) => c.diagnostics);
  return [...all.filter((d) => d.level === 'error'), ...onChangedLines(all.filter((d) => d.level === 'warning'), diff)];
}

interface Placed {
  readonly file: string;
  readonly line: number;
  readonly endLine?: number | undefined;
  readonly confidence?: number | undefined;
}

const distance = (f: Placed, d: Diagnostic): number => (d.line < f.line ? f.line - d.line : d.line > (f.endLine ?? f.line) ? d.line - (f.endLine ?? f.line) : 0);

/**
 * For each finding, the tool report that backs it, if any. One report backs one finding only: the
 * nearest in the same file within CORROBORATION_LINES (ties go to the higher verifier score), so an
 * unrelated finding a line away is not confirmed by the same compiler error. A finding with several
 * reports keeps an error before a warning, then the nearest.
 */
export function corroborations(findings: readonly Placed[], diagnostics: readonly Diagnostic[]): (Corroboration | undefined)[] {
  const best: ({ d: Diagnostic; at: number } | undefined)[] = findings.map(() => undefined);
  for (const d of diagnostics) {
    let pick = -1;
    findings.forEach((f, i) => {
      if (f.file !== d.file || distance(f, d) > CORROBORATION_LINES) return;
      const cur = findings[pick];
      if (!cur || distance(f, d) < distance(cur, d) || (distance(f, d) === distance(cur, d) && (f.confidence ?? -1) > (cur.confidence ?? -1))) pick = i;
    });
    const f = findings[pick];
    if (!f) continue;
    const at = distance(f, d);
    const had = best[pick];
    if (!had || Number(d.level === 'error') > Number(had.d.level === 'error') || (d.level === had.d.level && at < had.at)) best[pick] = { d, at };
  }
  return best.map((b) => (b ? { source: b.d.source, line: b.d.line, message: b.d.message } : undefined));
}

/** The tool report backing a single finding considered alone. */
export function corroborationFor(f: Placed, diagnostics: readonly Diagnostic[]): Corroboration | undefined {
  return corroborations([f], diagnostics)[0];
}

/**
 * A tool report at the same place only shows that something is wrong near there, not that it is what
 * the finding says (a lint warning can sit on the line of an unrelated logic claim), and how often the
 * two agree is unmeasured. So it counts only together with the verifier: verified and scored at least
 * MEDIUM_CONFIDENCE.
 */
export function toolBacked(f: { readonly status: string; readonly confidence?: number | undefined; readonly corroboration?: Corroboration | undefined }): boolean {
  return f.status === 'verified' && f.corroboration !== undefined && (f.confidence ?? 0) >= MEDIUM_CONFIDENCE;
}

/** The tier a reviewer can rely on: verified and scored at or above its model's cutoff, or tool-backed (see toolBacked). */
export function inHighTier(f: { readonly status: string; readonly confidence?: number | undefined; readonly corroboration?: Corroboration | undefined }, model?: string): boolean {
  return f.status === 'verified' && (toolBacked(f) || tierOf(f.confidence, model) === 'high');
}
