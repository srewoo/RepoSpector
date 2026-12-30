import { ciChecks, linkedIssues, prDetails, rulesAt, type ApiClient, type ReviewTarget } from '@repospector/core';
import type { PrExtras } from './run-types.js';

/** Rules at the PR base, linked issues and CI results, read with the same API client as the review. */
export async function prExtras(target: ReviewTarget, api: ApiClient, fileAt: (p: string, sha: string) => Promise<string>, headSha: string): Promise<PrExtras> {
  const d = await prDetails(target, api);
  const [rules, linked, ci] = await Promise.all([
    d.baseSha ? rulesAt(fileAt, d.baseSha) : Promise.resolve({ text: '', files: [] }),
    linkedIssues(target, api, d),
    ciChecks(target, api, headSha).then(
      (checks) => ({ checks, checksError: undefined }),
      (e: unknown) => ({ checks: null, checksError: (e as { status?: number }).status === 403 || (e as { status?: number }).status === 401 ? 'the access token cannot read CI results' : (e as Error).message.slice(0, 120) }),
    ),
  ]);
  return { rules, issues: linked.issues, ticketKeys: linked.ticketKeys, checks: ci.checks, checksError: ci.checksError };
}
