// Which run owns a clicked file, and against which checkpoint its diff should be taken.
//
// Pure on purpose: the timeline card already folds a run's changes from two sources
// (`run.changes` = the daemon's end-of-run summary, `rollupRunChanges(run.items)` = the
// per-call `filesChanged` rows), and click routing has to read exactly the same fold or a
// file that is visibly listed in the card opens as a plain file. Keeping the decision here
// lets tests cover it without booting a session or a daemon.

import type { FileChange } from "@laji/client-core/shared/events";
import { rollupRunChanges } from "@laji/client-core/shared/file-changes";
import type { RunView } from "@laji/client-core/shared/model";

export type RunChanges = { checkpointId: string; files: FileChange[] };

/** The slice of a run this module needs; `RunView` satisfies it. */
export type ChangesSource = Pick<RunView, "changes" | "items">;
export type RunChangesSource = ChangesSource & Pick<RunView, "runId">;

/** Daemon-reported and clicked paths compare as workspace-relative posix: `\` → `/`, no `./` prefix. */
export function posixRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

/**
 * A run's change list as the timeline card renders it.
 *
 * Cancelled and failed runs never emit the summary, and a finished run can miss it (it is sent
 * after the terminal status); the per-call rows carry the same checkpoints and stay in the
 * timeline either way, so they are the fallback — same rule as `Conversation`'s card.
 */
export function runChangesOf(run: ChangesSource | undefined): RunChanges | null {
  if (run === undefined) return null;
  return run.changes ?? rollupRunChanges(run.items);
}

/** Newest run that reported `rel`, with the checkpoint that run started from; null when untouched. */
export function findChangedFileCheckpoint(
  runs: readonly RunChangesSource[],
  rel: string,
): { runId: string; checkpointId: string } | null {
  const needle = posixRel(rel);
  const lowerNeedle = needle.toLowerCase();
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i];
    if (run === undefined) continue;
    const changes = runChangesOf(run);
    if (!changes || changes.checkpointId === "") continue;
    const hit = changes.files.some((f) => {
      const p = posixRel(f.path);
      return p === needle || p.toLowerCase() === lowerNeedle;
    });
    if (hit) return { runId: run.runId, checkpointId: changes.checkpointId };
  }
  return null;
}
