// The Git drawer's dedicated "冲突" (Conflicts) tab: every conflicted file of
// the unmerged index, with the same list + preview + actions as IDEA's
// Conflicts dialog — accept either side, open in editor, and the primary entry
// into the 3-way merge tool. The commit tab keeps its own 合并冲突 group; this
// tab is the always-available full view. Data refreshes on every git event.
import { useCallback, useEffect, useState } from "react";

import { useT } from "../i18n";
import { onGitChanged } from "../git-events";
import { conflictPaneLabels, type ConflictSourceInfo } from "../conflict-origin";
import { isConflictStatus } from "./fileChip";
import { useDelayedFlag } from "../use-delayed-flag";
import { ConflictsPanel, type UnmergedFile } from "./ConflictsDialog";
import { ConflictCompareDialog, type ConflictVersions } from "./ConflictCompareDialog";

interface Props {
  workspaceKey: string;
  onError(message: string): void;
  /** Success feedback after the unmerged list drains. */
  onNotify?(message: string): void;
}

export function ConflictTab({ workspaceKey, onError, onNotify }: Props) {
  const t = useT();
  const [files, setFiles] = useState<UnmergedFile[]>([]);
  /** False until the first unmerged-list round-trip lands — distinguishes
   *  "not loaded yet" from a genuinely empty conflict list. */
  const [loaded, setLoaded] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  const [conflictSource, setConflictSource] = useState<ConflictSourceInfo | null>(null);
  /** The three-way merge view opened from the panel. */
  const [conflictCompare, setConflictCompare] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      // One fused `git status --branch` answers everything this tab asks on open:
      // the unmerged rows (porcelain already marks UU/AA/DD) and the current branch.
      // The old open spent three spawn chains — unmerged list, conflict source, and
      // a whole `git log` page just to read the branch — which on a machine where a
      // spawn costs ~0.7 s was the slowest tab in the drawer.
      const view = await window.nerve.invoke("git:status", {});
      const conflicts = (view.changes ?? []).filter((c) => isConflictStatus(c.status));
      setFiles(conflicts.map((c) => ({ path: c.path, status: c.status })));
      setBranch(view.branch);
      // Naming both sides (merge / rebase / cherry-pick) only matters once there is
      // a conflict to show, so a clean tree never pays for it.
      setConflictSource(
        conflicts.length === 0
          ? null
          : ((await window.nerve.invoke("git:conflictSource", {}).catch(() => null)) as ConflictSourceInfo | null),
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load, workspaceKey]);

  // A resolve elsewhere (commit tab, branch switcher, log) moves the index too.
  useEffect(() => onGitChanged(() => void load()), [load]);

  /** Re-read the unmerged list after a mutation; empty → success feedback. */
  const drain = useCallback(
    async (notify: boolean) => {
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        const rest = (u.files ?? []) as UnmergedFile[];
        setFiles(rest);
        setConflictCompare((cur) => (rest.some((f) => f.path === cur) ? cur : null));
        if (notify && rest.length === 0) onNotify?.(t("git.conflictsResolved"));
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, t],
  );

  const resolveConflicts = useCallback(
    async (paths: string[], side: "ours" | "theirs") => {
      let failed = "";
      for (const p of paths) {
        const res = await window.nerve.invoke("git:resolveConflict", { path: p, side });
        if (!res.ok) failed = res.error ?? "git failed";
      }
      if (failed !== "") onError(failed);
      await drain(true);
    },
    [drain, onError],
  );

  const markConflictResolved = useCallback(
    async (path: string) => {
      const res = await window.nerve.invoke("git:markResolved", { path });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      await drain(true);
    },
    [drain, onError],
  );

  const openConflictFile = useCallback(
    (path: string) => {
      void window.nerve
        .invoke("editor:openFile", { workspace: workspaceKey, relPath: path })
        .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
    },
    [onError, workspaceKey],
  );

  const applyConflictResolution = useCallback(
    async (p: string, content: string) => {
      const res = await window.nerve.invoke("git:writeConflictResolution", { path: p, content });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      await drain(true);
    },
    [drain, onError],
  );

  const labels = conflictPaneLabels(t, conflictSource?.branch ?? branch, conflictSource);
  // Delayed on purpose: a conflict list that lands in 200 ms should never flash a
  // progress bar (the swap from indicator to rows is the "loaded again" feel).
  const showLoading = useDelayedFlag(!loaded);

  return (
    <div className="nd-conflict-tab">
      <ConflictsPanel
        files={files}
        loading={showLoading}
        yoursLabel={labels.yours}
        theirsLabel={labels.theirs}
        onResolve={(paths, side) => void resolveConflicts(paths, side)}
        onMarkResolved={(path) => void markConflictResolved(path)}
        onOpenFile={openConflictFile}
        onCompare={(p) => setConflictCompare(p)}
      />
      {conflictCompare !== null ? (
        <ConflictCompareDialog
          path={conflictCompare}
          yoursLabel={labels.yours}
          theirsLabel={labels.theirs}
          fetchVersions={(p) => window.nerve.invoke("git:conflictVersions", { path: p }) as Promise<ConflictVersions>}
          onAccept={(p, side) => {
            setConflictCompare(null);
            void resolveConflicts([p], side);
          }}
          onApply={(p, content) => {
            setConflictCompare(null);
            void applyConflictResolution(p, content);
          }}
          onClose={() => setConflictCompare(null)}
        />
      ) : null}
    </div>
  );
}
