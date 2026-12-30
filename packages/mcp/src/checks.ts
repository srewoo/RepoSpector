import { checksLine, type CheckStatus, type CiCheck } from '@repospector/core';

/**
 * A submitted check. One with neither a status nor an exit code has an unknown outcome: core has no
 * such status, so it is stored as not finished ("pending") with this flag, and never counts as passed.
 */
export type McpCheck = CiCheck & { readonly unknown?: boolean | undefined };

export function outcomeOf(status: CheckStatus | undefined, exitCode: number | undefined): Pick<McpCheck, 'status' | 'unknown'> {
  if (status) return { status };
  if (exitCode === undefined) return { status: 'pending', unknown: true };
  return { status: exitCode === 0 ? 'passed' : 'failed' };
}

/** checksLine, with checks of unknown outcome named apart instead of counted. */
export function checkSummary(results: readonly McpCheck[]): string {
  const unknown = results.filter((r) => r.unknown);
  if (unknown.length === 0) return checksLine(results);
  const known = results.filter((r) => !r.unknown);
  const names = unknown.slice(0, 5).map((r) => r.name).join(', ');
  const note = `${unknown.length} with unknown outcome (${names}${unknown.length > 5 ? ', …' : ''})`;
  return known.length ? `${checksLine(known).replace(/\.$/, '')}, ${note}.` : `CI: ${note}.`;
}
