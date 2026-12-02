// File-change list folding, shared by every place that turns change sources into one card:
// a segment's per-call rows (`rollupRunChanges`) and the end-of-run summaries of all segments of a
// continued turn (`continueChainChanges`). Leaf module on purpose — `run-continue` needs the fold
// but must not import the reducer, which imports `run-continue`.

import type { FileChange } from "./events";
import type { RunItem } from "./model";

/** A rename carries its old path, so `new ← old` merges with itself and nothing else. */
export function fileChangeKey(f: FileChange): string {
  return `${f.path}\u0000${f.previousPath}`;
}

/**
 * Merge change lists into one row per path.
 *
 * Line counts accumulate (a file written twice reports the file's real +/−) and the first sighting
 * keeps the kind, so a file the run created stays `created`. Mirrors the daemon's
 * `aggregate_changes` on every field the card renders; the fold rules it adds beyond that
 * (created→deleted cancels) are the daemon's own and stay out of the client-side union.
 *
 * Order matters: lists are folded left to right.
 */
export function accumulateFileChanges(lists: Iterable<readonly FileChange[]>): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const files of lists) {
    for (const f of files) {
      const key = fileChangeKey(f);
      const prev = byPath.get(key);
      if (!prev) {
        byPath.set(key, { ...f });
        continue;
      }
      byPath.set(key, {
        ...prev,
        addedLines: prev.addedLines + f.addedLines,
        removedLines: prev.removedLines + f.removedLines,
      });
    }
  }
  return [...byPath.values()];
}

/**
 * Rebuild a segment's `changes` from its per-call `filesChanged` rows.
 *
 * The daemon's authoritative summary (`files_changed` with `is_summary=true`) is emitted after the
 * terminal status, so a client that has already seen the run finish can miss it and be left with
 * `RunView.changes === null` — the file-change card then has no data at all and disappears. The
 * failed and cancelled paths never emit it in the first place. The per-call rows carry the same
 * checkpoint and stay in the timeline either way, so they are the fallback: same path merges once,
 * line counts accumulate (a file written twice is one row with the run's real +/−), and the first
 * sighting keeps the kind — a file the run created stays `created`.
 *
 * Returns null when nothing changed, so callers keep treating "no changes" as absent.
 */
export function rollupRunChanges(items: RunItem[]): { checkpointId: string; files: FileChange[] } | null {
  const rowFiles: FileChange[][] = [];
  let checkpointId = "";
  for (const item of items) {
    if (item.kind !== "filesChanged") continue;
    // Latest non-empty wins: a run that wrote again after a rollback changed against a newer
    // checkpoint, and that is the one a further restore should target.
    if (item.checkpointId !== "") checkpointId = item.checkpointId;
    rowFiles.push(item.files);
  }
  const files = accumulateFileChanges(rowFiles);
  if (files.length === 0) return null;
  return { checkpointId, files };
}
