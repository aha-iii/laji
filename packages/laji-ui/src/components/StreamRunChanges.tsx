import { useMemo, useState, type MouseEvent } from "react";

import type { FileChange } from "@laji/client-core/shared/events";
import type { RunView } from "@laji/client-core/shared/model";
import { isBrowserOpenablePath } from "../browser-openable";
import { fileBasename } from "../file-change-preview";
import { buildFilesHarnessModel } from "../harness-stream-kind";
import { useI18n } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { FilePathContextMenu } from "./FilePathContextMenu";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";

interface Props {
  runId: string;
  files: FileChange[];
  checkpointId: string;
  terminal: boolean;
  canRestore: boolean;
  restored?: RunView["restored"];
  /**
   * Workspace-relative paths that still exist on disk. Entries the host could not confirm are
   * hidden as "vanished" rows instead of keeping a clickable ghost of a deleted file.
   * `null` = host cannot tell, so every entry renders.
   */
  livePaths?: ReadonlySet<string> | null;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  /** Open a browser-viewable file (html, image, pdf, …) in the system browser. */
  onOpenInBrowser?(path: string): void;
  /** Copy the workspace file path (host may resolve it to an absolute path). */
  onCopyFilePath?(path: string): void;
  /** Show the workspace file in the OS file manager. Omit to hide the menu item. */
  onRevealInFolder?(path: string): void;
  /** Multi-file checkpoint review (Changes 面板 / vscode.changes). */
  /** `surface` 决定变更审查的落点："panel"（缺省）= 右侧变更面板，"dialog" = 弹框。 */
  onOpenRunReview?(runId: string, checkpointId: string, paths: string[], surface?: "panel" | "dialog"): void;
  onRestore?(checkpointId: string): void;
}

type PendingConfirm = {
  title: string;
  checkpointId: string;
};

function rowKey(f: FileChange): string {
  return `${f.path}:${f.previousPath ?? ""}`;
}

/** Run-level file change summary — Harness 卡片（见 docs/prototypes/harness-file-changes.html）。 */
export function StreamRunChanges({
  runId,
  files,
  checkpointId,
  terminal,
  canRestore,
  restored,
  livePaths = null,
  onOpenFile,
  onOpenInBrowser,
  onCopyFilePath,
  onRevealInFolder,
  onOpenRunReview,
  onRestore,
}: Props) {
  const { t, tn } = useI18n();
  const [pathMenu, setPathMenu] = useState<{ x: number; y: number; path: string; browser: boolean } | null>(null);
  const [keptKeys, setKeptKeys] = useState<Set<string>>(() => new Set());
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const rolledBack = isChangesRolledBack(checkpointId, restored);

  // A path dropped from `files` would also drop its `keptKeys` bookkeeping, so filter only what the
  // host positively reported missing and leave the rest untouched.
  const onDisk = useMemo(() => {
    if (!livePaths) return files;
    return files.filter((f) => f.kind === "deleted" || livePaths.has(f.path));
  }, [files, livePaths]);
  // A rolled-back run's own paths are gone from disk by definition, so the filter above would empty
  // the list and read as "this run never changed anything". Keep the rows and let `is-undone` say
  // what they are; the actions still follow `onDisk` — nothing vanished, so nothing to report.
  const visibleFiles = rolledBack ? files : onDisk;
  const vanishedCount = rolledBack ? 0 : files.length - onDisk.length;

  // Line counts follow the same set as the list, so a file created and deleted inside the run does
  // not inflate the summary of a card whose other files really did change.
  const added = visibleFiles.reduce((n, f) => n + f.addedLines, 0);
  const removed = visibleFiles.reduce((n, f) => n + f.removedLines, 0);

  const pendingKeys = useMemo(() => {
    if (rolledBack) return new Set<string>();
    return new Set(visibleFiles.filter((f) => !keptKeys.has(rowKey(f))).map(rowKey));
  }, [visibleFiles, keptKeys, rolledBack]);

  const keptCount = rolledBack ? 0 : visibleFiles.filter((f) => keptKeys.has(rowKey(f))).length;
  const pendingCount = pendingKeys.size;
  const allProcessed = !rolledBack && pendingCount === 0 && visibleFiles.length > 0;
  /** Nothing left to review: every reported path already vanished from disk. */
  const allVanished = visibleFiles.length === 0 && files.length > 0;

  const countChip =
    pendingCount === visibleFiles.length || rolledBack
      ? tn("files.count", visibleFiles.length)
      : t("files.pendingChip", { pending: pendingCount, total: visibleFiles.length });

  const statusText = useMemo(() => {
    if (rolledBack) {
      if (restored?.failed && restored.failed > 0) {
        return tn("files.restoredWith", restored.failed);
      }
      return t("files.status.allUndone");
    }
    if (visibleFiles.length > 0 && keptCount === visibleFiles.length) return t("files.status.allKept");
    if (allProcessed) return t("files.status.processed", { kept: keptCount, undone: 0 });
    return "";
  }, [allProcessed, visibleFiles.length, keptCount, restored, rolledBack, t, tn]);

  const undoFile = (e: MouseEvent, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!onRestore || checkpointId === "" || !canRestore || rolledBack) return;
    const base = fileBasename(path);
    setPendingConfirm({
      title:
        visibleFiles.length === 1
          ? t("files.undoConfirm.one", { path: base })
          : t("files.undoConfirm.other", { path: base, n: visibleFiles.length }),
      checkpointId,
    });
  };

  const undoAll = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!onRestore || checkpointId === "" || !canRestore || rolledBack || pendingCount === 0) return;
    setPendingConfirm({
      title: t("files.undoAllConfirm", { n: visibleFiles.length }),
      checkpointId,
    });
  };

  const confirmRestore = () => {
    if (!pendingConfirm || !onRestore) return;
    onRestore(pendingConfirm.checkpointId);
    setPendingConfirm(null);
  };

  const keepAll = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (rolledBack || pendingCount === 0) return;
    setKeptKeys(new Set(files.map(rowKey)));
  };

  const review = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const paths = reviewPathsFromFiles(onDisk);
    if (paths.length === 0) return;
    // Prefer the multi-file review even without a checkpoint id: the host falls back to
    // per-run checkpoints when the requested one matches everything on disk.
    if (onOpenRunReview) {
      // 「审查变更」走弹框：不再抢右侧变更面板，内容与面板版同一份。
      onOpenRunReview(runId, checkpointId, paths, "dialog");
      return;
    }
    onOpenFile(paths[0]!, undefined, undefined, "diff");
  };

  const undoRestore = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!onRestore || !restored?.undoCheckpointId) return;
    onRestore(restored.undoCheckpointId);
  };

  const metaSuffix = rolledBack ? ` · ${t("files.restored")}` : "";

  // Every reported path already vanished and nothing was restored: there is no file to review,
  // nothing to undo and nothing to keep. Render nothing at all rather than an empty shell with
  // stats and action buttons — git has no entry for a new file deleted before the diff either.
  if (allVanished && !rolledBack) return null;

  return (
    <>
      {/* `defaultOpen` is not a React DOM prop (React dropped it and warned), so the body — file rows,
          status and the restore action — used to render collapsed. `open` matches the prototype and
          `ShellHarnessBlock`; the user can still collapse it by hand. */}
      <details
        className={`files-harness-block${rolledBack ? " files-harness-block--restored" : ""}`}
        open
      >
        <summary className="files-harness-summary">
          <Icon name="chevron" size={14} className="files-harness-chev" />
          <HarnessStreamRow
            className="files-harness-summary-row"
            model={buildFilesHarnessModel({
              tagLabel: t("files.harnessTag"),
              name: t("files.changed"),
              meta: `${countChip}${metaSuffix}`,
              statAdded: added,
              statRemoved: removed,
            })}
            shimmerName={false}
          />
        </summary>
        <div className="files-harness-body">
          <ul className="files-harness-list" aria-label={t("files.changed")}>
            {visibleFiles.map((f) => {
              const key = rowKey(f);
              const kept = !rolledBack && keptKeys.has(key);
              // A plain click opens the file itself; the ±N stats button beside it is the diff
              // shortcut. The left tree follows the active document, so the file is both opened
              // and found.
              const canDiff = !rolledBack && f.kind !== "deleted";
              const stats = (
                <>
                  {f.addedLines > 0 ? <span className="stat-add">+{f.addedLines}</span> : null}
                  {f.removedLines > 0 ? <span className="stat-del">−{f.removedLines}</span> : null}
                </>
              );
              return (
                <li
                  key={key}
                  className={`files-harness-row${rolledBack ? " is-undone" : ""}${kept ? " is-kept" : ""}`}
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
                  <span className={`files-harness-kind change-${f.kind}`} title={f.kind}>
                    {kindBadge(f.kind)}
                  </span>
                  {f.kind === "deleted" || rolledBack ? (
                    <span className="files-harness-path is-muted" title={f.path}>
                      {fileBasename(f.path)}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="files-harness-path"
                      title={`${t("files.context.open")} · ${f.path}`}
                      onClick={() => onOpenFile(f.path, undefined, undefined, "file")}
                    >
                      {fileBasename(f.path)}
                    </button>
                  )}
                  {f.kind === "renamed" && f.previousPath ? (
                    <span className="files-harness-rename muted" title={f.previousPath}>
                      ← {fileBasename(f.previousPath)}
                    </span>
                  ) : null}
                  {canDiff && f.addedLines + f.removedLines > 0 ? (
                    <button
                      type="button"
                      className="files-harness-row-stats is-diff"
                      title={t("files.viewDiff.title")}
                      onClick={() => onOpenFile(f.path, undefined, undefined, "diff")}
                    >
                      {stats}
                    </button>
                  ) : (
                    <span className="files-harness-row-stats">{stats}</span>
                  )}
                  {onRestore && checkpointId !== "" ? (
                    <button
                      type="button"
                      className={`files-harness-undo${rolledBack || kept ? " is-done" : ""}`}
                      disabled={!canRestore || rolledBack || kept}
                      title={t(canRestore ? "files.undoRow.title" : "files.restore.pending")}
                      onClick={(e) => undoFile(e, f.path)}
                    >
                      {rolledBack ? t("files.undone") : kept ? t("files.kept") : t("files.undoRow")}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <div className={`files-harness-footer${statusText ? " has-status" : ""}`}>
            {statusText ? <span className="files-harness-status">{statusText}</span> : null}
            {vanishedCount > 0 ? (
              <span className="files-harness-status files-harness-vanished">
                {tn("files.vanished", vanishedCount)}
              </span>
            ) : null}
            <div className="files-harness-actions">
              {rolledBack && restored?.undoCheckpointId ? (
                <button type="button" className="harness-detail-chip" onClick={undoRestore}>
                  <Icon name="refresh" size={12} /> {t("files.undo")}
                </button>
              ) : (
                onRestore &&
                checkpointId !== "" && (
                  <>
                    <button
                      type="button"
                      className="harness-detail-chip"
                      disabled={!canRestore || pendingCount === 0}
                      title={t(canRestore ? "files.undoAll.title" : "files.restore.pending")}
                      onClick={undoAll}
                    >
                      {t("files.undoAll")}
                    </button>
                    <button
                      type="button"
                      className="harness-detail-chip"
                      disabled={pendingCount === 0}
                      title={t("files.keepAll.title")}
                      onClick={keepAll}
                    >
                      {t("files.keepAll")}
                    </button>
                  </>
                )
              )}
              {onDisk.length > 0 ? (
                <button
                  type="button"
                  className="harness-detail-chip harness-detail-chip--review"
                  title={t("files.reviewLiveHint")}
                  onClick={review}
                >
                  <Icon name="editorView" size={13} />
                  {t("stream.reviewChanges")}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </details>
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
      {pendingConfirm ? (
        <ConfirmDialog
          title={pendingConfirm.title}
          danger
          onConfirm={confirmRestore}
          onClose={() => setPendingConfirm(null)}
        />
      ) : null}
    </>
  );
}

/** Prefer reviewable paths; include deleted files when nothing else changed. */
export function reviewPathsFromFiles(files: FileChange[]): string[] {
  const openable = files.filter((f) => f.kind !== "deleted").map((f) => f.path);
  if (openable.length > 0) return openable;
  return files.map((f) => f.path);
}

/**
 * Whether a run's change list still has anything to show. A file created and deleted inside the
 * same run leaves no diff, no undo target and no row, so a run whose every path vanished is hidden
 * entirely — the same way git reports no entry for it.
 *
 * `livePaths == null` means the host could not tell, so the list is trusted as-is.
 */
export function hasReviewableChanges(
  files: FileChange[],
  livePaths: ReadonlySet<string> | null | undefined,
): boolean {
  if (files.length === 0) return false;
  if (!livePaths) return true;
  return files.some((f) => f.kind === "deleted" || livePaths.has(f.path));
}

/**
 * The run's file changes were rolled back to the checkpoint they were taken against. Its own paths
 * are gone from disk by then, so callers must keep the card on screen instead of letting the
 * live-path filter hide it — the rollback would otherwise leave only the standalone note.
 */
export function isChangesRolledBack(checkpointId: string, restored: RunView["restored"] | undefined): boolean {
  return restored !== null && restored !== undefined && restored.checkpointId === checkpointId;
}

function kindBadge(kind: FileChange["kind"]): string {
  switch (kind) {
    case "created":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "?";
  }
}
