import { useState } from "react";

import type { FileChange } from "@laji/client-core/shared/events";
import type { RunView } from "@laji/client-core/shared/model";
import { isBrowserOpenablePath } from "../browser-openable";
import { shortId } from "../format";
import { useI18n } from "../i18n";
import { FilePathContextMenu } from "./FilePathContextMenu";
import { Icon } from "./Icon";

interface Props {
  files: FileChange[];
  checkpointId: string;
  /** Summary card (run footer): opened by default and offers the checkpoint restore action. */
  summary: boolean;
  canRestore: boolean;
  /** Cursor-style primary Review button on the summary card. */
  showReview?: boolean;
  /** Last `CheckpointRestored` for the run; shows the restored state and an undo action. */
  restored?: RunView["restored"];
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  onOpenInBrowser?(path: string): void;
  onCopyFilePath?(path: string): void;
  /** Show the workspace file in the OS file manager. Omit to hide the menu item. */
  onRevealInFolder?(path: string): void;
  onRestore?(checkpointId: string): void;
}

const KIND_BADGE: Record<FileChange["kind"], string> = {
  created: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  unknown: "?",
};

export function FilesChangedCard({ files, checkpointId, summary, canRestore, showReview = false, restored, onOpenFile, onOpenInBrowser, onCopyFilePath, onRevealInFolder, onRestore }: Props) {
  const { t, tn } = useI18n();
  const [open, setOpen] = useState(summary);
  const [pathMenu, setPathMenu] = useState<{ x: number; y: number; path: string; browser: boolean } | null>(null);
  const added = files.reduce((n, f) => n + f.addedLines, 0);
  const removed = files.reduce((n, f) => n + f.removedLines, 0);
  // Restored back to this run's own checkpoint (not to an undo snapshot) = the edits are no longer on disk.
  const rolledBack = summary && restored !== null && restored !== undefined && restored.checkpointId === checkpointId;
  return (
    <div className={`tool tool-cat-write files-changed ${summary ? "files-summary" : ""} ${rolledBack ? "files-restored" : ""}`}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <Icon name="pencil" size={13} className="tool-icon" />
        <span className="tool-name">{t(summary ? "files.changed" : "files.written")}</span>
        <span className="tool-summary">
          {tn("files.count", files.length)}
          {rolledBack ? ` · ${t("files.restored")}` : ""}
        </span>
        <span className="tool-state">
          <span className="diff-add">+{added}</span>
          <span className="diff-del">−{removed}</span>
        </span>
        {summary && showReview && files.length > 0 && (
          <button
            type="button"
            className="btn btn-primary btn-sm files-review-btn"
            onClick={(e) => {
              e.stopPropagation();
              const first = files.find((f) => f.kind !== "deleted");
              if (first) onOpenFile(first.path, undefined, undefined, "diff");
            }}
          >
            {t("stream.reviewChanges")}
          </button>
        )}
      </button>
      {open && (
        <div className="tool-body">
          <ul className="file-list">
            {files.map((f) => (
              <li
                key={`${f.path}:${f.previousPath}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setPathMenu({
                    x: e.clientX,
                    y: e.clientY,
                    path: f.path,
                    browser: f.kind !== "deleted" && isBrowserOpenablePath(f.path),
                  });
                }}
              >
                <span className={`change-kind change-${f.kind}`} title={f.kind}>
                  {KIND_BADGE[f.kind]}
                </span>
                {f.kind === "deleted" ? (
                  <span className="file-path muted">{f.path}</span>
                ) : (
                  <button
                    className="file-chip file-chip-diff"
                    title={t("files.viewDiff.title")}
                    onClick={() => onOpenFile(f.path, undefined, undefined, "diff")}
                  >
                    <Icon name="file" size={11} /> {f.path}
                    <span className="file-diff-label">{t("files.viewDiff")}</span>
                  </button>
                )}
                {f.kind === "renamed" && f.previousPath && <span className="muted"> ← {f.previousPath}</span>}
                <span className="spacer" />
                <span className="diff-add">+{f.addedLines}</span>
                <span className="diff-del">−{f.removedLines}</span>
              </li>
            ))}
          </ul>
          {summary && (
            <p className="files-diff-hint muted">{t("files.diffHint")}</p>
          )}
          {summary && onRestore && checkpointId !== "" && (
            <div className="approval-actions">
              <button
                className="btn btn-secondary btn-sm"
                disabled={!canRestore}
                title={t(canRestore ? "files.restore.title" : "files.restore.pending")}
                onClick={() => onRestore(checkpointId)}
              >
                <Icon name="history" size={12} /> {t(rolledBack ? "files.restoreAgain" : "files.restore")}
              </button>
              {restored && restored.undoCheckpointId !== "" && (
                <button className="btn btn-secondary btn-sm" title={t("files.undo.title", { id: restored.undoCheckpointId })} onClick={() => onRestore(restored.undoCheckpointId)}>
                  <Icon name="refresh" size={12} /> {t("files.undo")}
                </button>
              )}
              <span className="muted run-id" title={checkpointId}>
                {shortId(checkpointId)}
              </span>
              {restored && (
                <span className={`muted ${restored.failed > 0 ? "error-text" : ""}`} title={t("files.undoCheckpoint", { id: restored.undoCheckpointId })}>
                  {restored.failed > 0 ? tn("files.restoredWith", restored.failed) : t("files.restored")} · {t("files.undoCheckpoint", { id: shortId(restored.undoCheckpointId) })}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {pathMenu ? (
        <FilePathContextMenu
          x={pathMenu.x}
          y={pathMenu.y}
          showBrowser={pathMenu.browser}
          onOpenFile={(intent) => onOpenFile(pathMenu.path, undefined, undefined, intent)}
          onOpenInBrowser={onOpenInBrowser ? () => onOpenInBrowser(pathMenu.path) : undefined}
          onCopyPath={() => {
            if (onCopyFilePath) onCopyFilePath(pathMenu.path);
            else void navigator.clipboard.writeText(pathMenu.path);
          }}
          onRevealInFolder={onRevealInFolder ? () => onRevealInFolder(pathMenu.path) : undefined}
          onClose={() => setPathMenu(null)}
        />
      ) : null}
    </div>
  );
}
