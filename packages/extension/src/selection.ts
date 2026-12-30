/**
 * The findings the user ticked or unticked, per run, kept while the panel is open. The results view
 * is rebuilt on every broadcast; without this a finding the user unticked would be ticked again
 * and posted.
 */
const choices = new Map<string, Map<string, boolean>>();

export function rememberPick(runId: string, findingId: string, on: boolean): void {
  const run = choices.get(runId) ?? new Map<string, boolean>();
  choices.set(runId, run.set(findingId, on));
}

/** The defaults with the user's own choices applied; a posted finding is never selected again. */
export function selectedFor(runId: string, ids: readonly string[], defaults: ReadonlySet<string>, posted: ReadonlySet<string>): Set<string> {
  const run = choices.get(runId);
  return new Set(ids.filter((id) => !posted.has(id) && (run?.get(id) ?? defaults.has(id))));
}
