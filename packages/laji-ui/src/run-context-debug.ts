import type { RunView } from "@laji/client-core/shared/model";

export function runHasContextDebug(run: RunView): boolean {
  return Boolean(run.contextBreakdown || run.queryRefined || run.lastCompaction);
}

/** Runs belonging to one sidebar session (root + follow-ups + mirrored children). */
export function runsInSessionChain(runs: readonly RunView[], sessionRootRunId: string): RunView[] {
  const root = sessionRootRunId.trim();
  if (!root || runs.length === 0) return [];

  const byId = new Map(runs.map((r) => [r.runId, r]));
  if (!byId.has(root)) {
    return runs.filter((run) => resolveRunSessionRoot(run, runs) === root);
  }

  const inSession = new Set<string>([root]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const run of runs) {
      const parent = run.parentRunId;
      if (parent && inSession.has(parent) && !inSession.has(run.runId)) {
        inSession.add(run.runId);
        changed = true;
      }
    }
  }
  return runs.filter((run) => inSession.has(run.runId));
}

function resolveRunSessionRoot(run: RunView, runs: readonly RunView[]): string {
  const byId = new Map(runs.map((r) => [r.runId, r]));
  let current: RunView = run;
  const seen = new Set<string>();
  while (current.parentRunId) {
    if (seen.has(current.runId)) break;
    seen.add(current.runId);
    const parent = byId.get(current.parentRunId);
    if (!parent) break;
    current = parent;
  }
  return current.runId;
}

/**
 * Pick the run whose context diagnostics should appear in the float panel.
 * Strictly follows the turn the user selected in `ChatTurnNav` — never falls back to another turn.
 */
export function pickContextDebugRun(
  runs: RunView[],
  preferredRunId: string | null | undefined,
  sessionRootRunId?: string | null,
): RunView | null {
  const scoped =
    sessionRootRunId != null && sessionRootRunId.trim() !== ""
      ? runsInSessionChain(runs, sessionRootRunId)
      : runs;

  if (scoped.length === 0) return null;

  const targetId = preferredRunId?.trim() || null;
  if (targetId) {
    const run = scoped.find((r) => r.runId === targetId);
    return run && runHasContextDebug(run) ? run : null;
  }

  // Single-turn sessions have no turn nav; show that turn when it has diagnostics.
  if (scoped.length === 1) {
    const only = scoped[0]!;
    return runHasContextDebug(only) ? only : null;
  }

  return null;
}
