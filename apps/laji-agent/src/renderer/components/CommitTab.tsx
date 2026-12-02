// Commit tool window (JetBrains "Commit"): toolbar, ticked flat file list with
// per-type icons and status-coloured names + grey dir suffix, collapsible groups,
// Amend row, message box, Commit / Commit and Push. Clicking a file (or the row's
// hover eye) opens the work-tree diff in the app-wide in-place diff dialog.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { gitTask } from "../git-tasks";
import { useDelayedFlag } from "../use-delayed-flag";
import { conflictPaneLabels, type ConflictSourceInfo } from "../conflict-origin";
import { openGlobalRunReview, runReviewFromDiff } from "./runReviewDialogBus";
import { isConflictStatus, splitPath, statusLetter, typeChip } from "./fileChip";
import { ConflictsDialog, type UnmergedFile } from "./ConflictsDialog";
import { ConflictCompareDialog, type ConflictVersions } from "./ConflictCompareDialog";
import { ContextMenu } from "./ContextMenu";
import type { ContextMenuItem } from "./ContextMenu";

interface Props {
  workspaceKey: string;
  onError(message: string): void;
  onClose(): void;
  /** Success feedback for the file context-menu mutations. */
  onNotify?(message: string): void;
}

export function CommitTab({ workspaceKey, onError, onClose, onNotify }: Props) {
  const t = useT();
  const [loading, setLoading] = useState(true);
  const [notRepo, setNotRepo] = useState(false);
  /** A failed `git status` read — the empty list below is then an unknown, not a clean tree. */
  const [statusError, setStatusError] = useState<string | null>(null);
  const [changes, setChanges] = useState<Array<{ path: string; status: string }>>([]);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  /** Group-header collapse (Changes / Unversioned Files). */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Commit-message history popup (IDEA Ctrl+M); messages load on first open. */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  /** Fixed-position anchor for the history popup (portal — drawer clips absolutes). */
  const [historyPos, setHistoryPos] = useState<{ left: number; width: number; bottom: number } | null>(null);
  /** Wrapper of the whole bottom section — click-outside closes the popup. */
  const bottomRef = useRef<HTMLDivElement>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  /** File-row context menu (IDEA commit context menu). */
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; status: string } | null>(null);
  /** Destructive actions (rollback / delete) confirm before running. */
  const [confirm, setConfirm] = useState<{ kind: "rollback" | "delete"; path: string } | null>(null);
  /** Current branch (names the "Yours" side of the conflict dialogs). */
  const [branch, setBranch] = useState<string | null>(null);
  /** "解决" on the merge-conflicts group → IDEA's Conflicts dialog over the unmerged index. */
  const [conflictFiles, setConflictFiles] = useState<UnmergedFile[] | null>(null);
  /** Which operation left the index unmerged (merge / cherry-pick / rebase / stash pop). */
  const [conflictSource, setConflictSource] = useState<ConflictSourceInfo | null>(null);
  /** The three-way Base/Yours/Theirs merge view opened from the Conflicts dialog. */
  const [conflictCompare, setConflictCompare] = useState<string | null>(null);

  useEffect(() => {
    if (conflictFiles === null) {
      setConflictSource(null);
      return;
    }
    let alive = true;
    window.nerve
      .invoke("git:conflictSource", {})
      .then((s) => {
        if (alive) setConflictSource(s as ConflictSourceInfo);
      })
      .catch(() => {
        if (alive) setConflictSource(null);
      });
    return () => {
      alive = false;
    };
  }, [conflictFiles]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const view = await window.nerve.invoke("git:status", {});
      setNotRepo(!view.isRepo);
      setBranch(view.branch);
      setChanges(view.changes);
      setStatusError(view.error ?? null);
      // Nothing ticked by default — the user opts files in explicitly.
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void refresh();
  }, [refresh, workspaceKey]);

  const groups = useMemo(() => {
    const conflicts: Array<{ path: string; status: string }> = [];
    const modified: Array<{ path: string; status: string }> = [];
    const untracked: Array<{ path: string; status: string }> = [];
    for (const change of changes) {
      if (isConflictStatus(change.status)) conflicts.push(change);
      else (change.status.trim() === "??" ? untracked : modified).push(change);
    }
    // Flat list, alphabetical like the IDE's commit view — dir goes to the grey suffix.
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    conflicts.sort(byPath);
    modified.sort(byPath);
    untracked.sort(byPath);
    return { conflicts, modified, untracked };
  }, [changes]);

  const toggle = useCallback((path: string) => {
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const toggleAll = useCallback((paths: string[], on: boolean) => {
    setTicked((prev) => {
      const next = new Set(prev);
      for (const path of paths) {
        if (on) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }, []);

  const toggleGroup = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // History popup: lazy-load the message list on first open, Ctrl+M toggles,
  // a click outside the bottom section closes it.
  const toggleHistory = useCallback(() => {
    setHistoryOpen((open) => {
      if (!open) {
        const rect = bottomRef.current?.getBoundingClientRect();
        if (rect) {
          setHistoryPos({ left: rect.left + 8, width: rect.width - 16, bottom: window.innerHeight - rect.top + 6 });
        }
      }
      return !open;
    });
  }, []);

  useEffect(() => {
    if (!historyOpen || history.length > 0) return;
    let cancelled = false;
    void window.nerve
      .invoke("git:messageHistory", {})
      .then((messages) => {
        if (!cancelled) setHistory(Array.isArray(messages) ? messages : []);
      })
      .catch(() => setHistory([]));
    return () => {
      cancelled = true;
    };
  }, [historyOpen, history.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && (e.key === "m" || e.key === "M")) {
        e.preventDefault();
        toggleHistory();
      } else if (e.key === "Escape") {
        setHistoryOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleHistory]);

  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element;
      if (bottomRef.current?.contains(target)) return;
      if (target.closest?.(".nd-commit-history")) return;
      setHistoryOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [historyOpen]);

  const openDiff = useCallback(
    async (path: string) => {
      try {
        const diff = await window.nerve.invoke("git:diff", { path, mode: "worktree" });
        if (diff.binary) {
          onError(t("commit.binary"));
          return;
        }
        const gitPath = path.replace(/\\/g, "/");
        /* 与右侧变更面板同一个审查视图，只换到弹框里。 */
        openGlobalRunReview(
          runReviewFromDiff({ title: gitPath, path: gitPath, original: diff.original, modified: diff.modified }),
        );
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, t],
  );

  const doCommit = useCallback(
    async (push: boolean) => {
      if (message.trim() === "") {
        onError(t("commit.needMessage"));
        return;
      }
      const paths = [...ticked];
      if (paths.length === 0) {
        onError(t("commit.needSelection"));
        return;
      }
      setBusy(true);
      try {
        const result = await gitTask(
          "git:commit",
          t("task.commit"),
          { message, paths, amend },
          t("task.cancelledText"),
        );
        if (!result.ok) {
          onError(t("commit.commitFailed", { detail: result.error ?? "" }));
          return;
        }
        setMessage("");
        setAmend(false);
        if (result.skipped && result.skipped.length > 0) {
          onNotify?.(t("commit.skippedGone", { n: result.skipped.length }));
        }
        if (push) {
          const pushed = await gitTask("git:push", t("task.push"), {}, t("task.cancelledText"));
          if (!pushed.ok) {
            onError(t("commit.pushFailed", { detail: pushed.error ?? "" }));
          }
        }
        await refresh();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [amend, message, onError, onNotify, refresh, t, ticked],
  );

  /* ---- Merge conflicts: the "解决" link on the conflicts group (IDEA's Conflicts
     dialog, shared with the branch switcher / Git log flows). ---- */

  /** Drain the unmerged list after a mutation; empty → close + notify + refresh. */
  const drainConflicts = useCallback(
    async (notify: boolean) => {
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        const rest = (u.files ?? []) as UnmergedFile[];
        if (rest.length === 0) {
          setConflictFiles(null);
          if (notify) onNotify?.(t("git.conflictsResolved"));
          await refresh();
        } else {
          setConflictFiles(rest);
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, refresh, t],
  );

  const openConflicts = useCallback(async () => {
    try {
      const u = await window.nerve.invoke("git:unmergedFiles", {});
      const files = (u.files ?? []) as UnmergedFile[];
      if (files.length === 0) return;
      setConflictFiles(files);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }, [onError]);

  /** Accept Yours/Theirs (one or many files): stage the chosen side. */
  const resolveConflicts = useCallback(
    async (paths: string[], side: "ours" | "theirs") => {
      let failed = "";
      for (const p of paths) {
        const res = await window.nerve.invoke("git:resolveConflict", { path: p, side });
        if (!res.ok) failed = res.error ?? "git failed";
      }
      if (failed !== "") onError(failed);
      await drainConflicts(true);
    },
    [drainConflicts, onError],
  );

  /** Hand-resolved in an editor: just stage the file. */
  const markConflictResolved = useCallback(
    async (path: string) => {
      const res = await window.nerve.invoke("git:markResolved", { path });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      await drainConflicts(true);
    },
    [drainConflicts, onError],
  );

  const openConflictFile = useCallback(
    (path: string) => {
      void window.nerve
        .invoke("editor:openFile", { workspace: workspaceKey, relPath: path })
        .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
    },
    [onError, workspaceKey],
  );

  /** Merge view Apply: write the merged content, stage the file, refresh the list. */
  const applyConflictResolution = useCallback(
    async (p: string, content: string) => {
      const res = await window.nerve.invoke("git:writeConflictResolution", { path: p, content });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      await drainConflicts(true);
    },
    [drainConflicts, onError],
  );

  const groupsSpec: Array<{ key: string; label: string; items: Array<{ path: string; status: string }>; resolve?: boolean }> = [
    { key: "conflicts", label: t("commit.mergeConflicts"), items: groups.conflicts, resolve: true },
    { key: "changes", label: t("commit.changes"), items: groups.modified },
    { key: "untracked", label: t("commit.untracked"), items: groups.untracked },
  ];

  const renderRow = (item: { path: string; status: string }) => {
    const itemPath = item.path;
    const status = item.status;
    const { letter, cls } = statusLetter(status);
    const chip = typeChip(itemPath);
    const { name, dir } = splitPath(itemPath);
    const on = ticked.has(itemPath);
    return (
      <div
        className={`nd-commit-row ${on ? "ticked" : ""}`}
        key={itemPath}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, path: itemPath, status });
        }}
      >
        <button
          type="button"
          className="nd-commit-check"
          aria-label={itemPath}
          aria-pressed={on}
          onClick={() => toggle(itemPath)}
        >
          {on ? <Icon name="check" size={11} /> : null}
        </button>
        <span className="nd-commit-type" style={{ color: chip.color }} title={`${letter} · ${itemPath}`}>
          {chip.glyph}
        </span>
        <button
          type="button"
          className="nd-commit-file"
          title={`${letter} · ${itemPath}`}
          onClick={() => (isConflictStatus(status) ? setConflictCompare(itemPath) : void openDiff(itemPath))}
        >
          <span className={`nd-commit-name nd-commit-name--${cls}`}>{name}</span>
          {dir !== "" ? <span className="nd-commit-dir">{dir}</span> : null}
        </button>
        <button
          type="button"
          className="nd-commit-preview"
          aria-label={t("commit.previewDiff")}
          title={t("commit.previewDiff")}
          onClick={() => (isConflictStatus(status) ? setConflictCompare(itemPath) : void openDiff(itemPath))}
        >
          <Icon name="eye" size={12} />
        </button>
      </div>
    );
  };

  const renderGroup = (spec: { key: string; label: string; items: Array<{ path: string; status: string }>; resolve?: boolean }) => {
    if (spec.items.length === 0) return null;
    const paths = spec.items.map((i) => i.path);
    const allOn = paths.every((p) => ticked.has(p));
    const isCollapsed = collapsed.has(spec.key);
    return (
      <div className={`nd-commit-group ${spec.resolve ? "nd-commit-group--conflict" : ""}`} key={spec.key}>
        <div className="nd-commit-group-head">
          <button
            type="button"
            className={`nd-commit-chev ${isCollapsed ? "" : "open"}`}
            aria-label={spec.label}
            onClick={() => toggleGroup(spec.key)}
          >
            <Icon name="chevron" size={10} />
          </button>
          <button
            type="button"
            className="nd-commit-check"
            aria-label={spec.label}
            aria-pressed={allOn}
            onClick={() => toggleAll(paths, !allOn)}
          >
            {allOn ? <Icon name="check" size={11} /> : null}
          </button>
          <span className="nd-commit-group-label">{spec.label}</span>
          {spec.resolve ? (
            <button type="button" className="nd-commit-resolve" onClick={() => void openConflicts()}>
              {t("commit.resolve")}
            </button>
          ) : null}
          <span className="nd-commit-group-count">
            {spec.items.length} {spec.items.length === 1 ? "file" : "files"}
          </span>
        </div>
        {!isCollapsed ? spec.items.map(renderRow) : null}
      </div>
    );
  };

  const empty = !loading && changes.length === 0;
  const nothingTicked = ticked.size === 0 && !amend;

  /** Run one file mutation: notify on success (+ reload status), surface git's stderr on failure. */
  const mutate = useCallback(
    async (call: Promise<{ ok: boolean; error?: string; patch?: string }>, done?: (res: { patch?: string }) => void) => {
      try {
        const res = await call;
        if (!res.ok) {
          onError(t("commit.menu.failed", { detail: res.error ?? "" }));
          return;
        }
        done?.(res);
        if (!res.patch) onNotify?.(t("commit.menu.done"));
        await refresh();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, refresh, t],
  );

  const runConfirmed = useCallback(() => {
    if (confirm === null) return;
    const { kind, path } = confirm;
    setConfirm(null);
    if (kind === "rollback") {
      void mutate(window.nerve.invoke("git:rollbackFiles", { paths: [path] }));
    } else {
      void mutate(window.nerve.invoke("git:deleteFiles", { paths: [path] }));
    }
  }, [confirm, mutate]);

  const fileMenuItems = useCallback(
    (path: string, status: string): ContextMenuItem[] => {
      const untracked = status.trim() === "??";
      const items: ContextMenuItem[] = [
        {
          id: "commitFile",
          label: t("commit.menu.commitFile"),
          icon: "check",
          onClick: () => {
            setTicked(new Set([path]));
            messageRef.current?.focus();
          },
        },
        {
          id: "rollback",
          label: t("commit.menu.rollback"),
          icon: "refresh",
          onClick: () => setConfirm({ kind: "rollback", path }),
        },
        {
          id: "diff",
          label: t("commit.menu.showDiff"),
          icon: "diff",
          onClick: () => void openDiff(path),
        },
        {
          id: "jump",
          label: t("commit.menu.jumpToSource"),
          icon: "editorView",
          onClick: () => void window.nerve.invoke("editor:openFile", { workspace: workspaceKey, relPath: path }),
        },
        {
          id: "delete",
          label: t("commit.menu.delete"),
          icon: "trash",
          danger: true,
          onClick: () => setConfirm({ kind: "delete", path }),
        },
      ];
      if (untracked) {
        items.push({
          id: "addVcs",
          label: t("commit.menu.addToVcs"),
          icon: "plus",
          onClick: () => void mutate(window.nerve.invoke("git:addFiles", { paths: [path] })),
        });
      }
      items.push(
        {
          id: "ignore",
          label: t("commit.menu.ignore"),
          icon: "ban",
          onClick: () => void mutate(window.nerve.invoke("git:ignoreAdd", { path })),
        },
        {
          id: "patch",
          label: t("commit.menu.copyPatch"),
          icon: "copy",
          disabled: untracked,
          onClick: () =>
            void mutate(window.nerve.invoke("git:diffPatch", { paths: [path] }), (res) => {
              void navigator.clipboard.writeText(res.patch ?? "").then(() => onNotify?.(t("commit.menu.patchCopied")));
            }),
        },
        {
          id: "refresh",
          label: t("scm.refresh"),
          icon: "refresh",
          onClick: () => void refresh(),
        },
      );
      return items;
    },
    [mutate, onError, onNotify, openDiff, refresh, t, workspaceKey],
  );

  const conflictLabels = conflictPaneLabels(t, conflictSource?.branch ?? branch, conflictSource);

  // Must stay BELOW every hook: an early return here would skip the later
  // useCallbacks and trip React error #300 (hook-count mismatch) the moment a
  // non-git workspace flips `notRepo` to true.
  if (notRepo) return <div className="nd-panel-empty">{t("scm.notRepo")}</div>;

  return (
    <div className="nd-commit">
      <div className="nd-commit-toolbar">
        <button className="icon-btn" title={t("scm.refresh")} onClick={() => void refresh()}>
          <Icon name="refresh" size={12} />
        </button>
        <button
          className="icon-btn"
          title={t("commit.previewDiff")}
          disabled={ticked.size === 0}
          onClick={() => {
            const first = changes.find((c) => ticked.has(c.path));
            if (first) void openDiff(first.path);
          }}
        >
          <Icon name="eye" size={12} />
        </button>
        <button
          className="icon-btn"
          title={t("commit.collapseAll")}
          onClick={() => setCollapsed((prev) => (prev.size === 0 ? new Set(groupsSpec.map((g) => g.key)) : new Set()))}
        >
          <Icon name="compress" size={12} />
        </button>
        <span className="spacer" />
        <button className="icon-btn" title={t("panel.close")} onClick={onClose}>
          <Icon name="x" size={12} />
        </button>
      </div>
      <div className="nd-commit-split">
      <div className="nd-commit-list">
        {/* No loading affordance at all: a text block would be swapped for the rows
            (that swap is what reads as a reload) and a progress line was just noise on
            a read that now lands in well under a second. The rows simply appear. */}
        {empty ? (
          <div className="nd-panel-empty">
            {statusError ? t("commit.statusFailed", { detail: statusError }) : t("commit.empty")}
          </div>
        ) : null}
        {groupsSpec.map((spec) => renderGroup(spec))}
      </div>
      <div className="nd-commit-bottom" ref={bottomRef}>
        {historyOpen && historyPos
          ? createPortal(
              <div
                className="nd-commit-history"
                role="listbox"
                aria-label={t("commit.messageHistory")}
                style={{ left: historyPos.left, width: historyPos.width, bottom: historyPos.bottom }}
              >
                {history.map((m, i) => (
                  <button
                    key={i}
                    type="button"
                    className="nd-commit-history-item"
                    onClick={() => {
                      setMessage(m);
                      setHistoryOpen(false);
                    }}
                  >
                    {m}
                  </button>
                ))}
                {message.trim() !== "" ? (
                  <button
                    type="button"
                    className="nd-commit-history-item active"
                    onClick={() => setHistoryOpen(false)}
                  >
                    {message}
                  </button>
                ) : null}
                {history.length === 0 && message.trim() === "" ? (
                  <div className="nd-commit-history-empty">{t("commit.empty")}</div>
                ) : null}
              </div>,
              document.body,
            )
          : null}
        <label
          className="nd-commit-amend"
          onClick={() => setAmend((v) => !v)}
        >
          <button
            type="button"
            className="nd-commit-check"
            aria-pressed={amend}
            aria-label={t("commit.amend")}
            tabIndex={-1}
          >
            {amend ? <Icon name="check" size={11} /> : null}
          </button>
          {t("commit.amend")}
          <button
            type="button"
            className="nd-commit-history-btn"
            title={t("commit.messageHistory")}
            aria-label={t("commit.messageHistory")}
            onClick={(e) => {
              e.stopPropagation();
              toggleHistory();
            }}
          >
            <Icon name="clock" size={12} />
          </button>
        </label>
        <textarea
          className="nd-commit-message"
          ref={messageRef}
          placeholder={t("commit.messagePlaceholder")}
          value={message}
          spellCheck={false}
          onChange={(e) => setMessage(e.target.value)}
        />
        <div className="nd-commit-actions">
          <button
            type="button"
            className="nd-commit-submit"
            disabled={busy || nothingTicked || changes.length === 0}
            onClick={() => void doCommit(false)}
          >
            {t("commit.button")}
          </button>
          <button
            type="button"
            className="nd-commit-submit nd-commit-submit--secondary"
            disabled={busy || nothingTicked || changes.length === 0}
            onClick={() => void doCommit(true)}
          >
            {t("commit.push")}
          </button>
        </div>
      </div>
      </div>
      {menu !== null ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={fileMenuItems(menu.path, menu.status)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {confirm !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setConfirm(null)}>
          <div
            className="nd-dialog nd-git-prompt-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-mcp-dialog-head">
              <h2>{confirm.kind === "rollback" ? t("commit.menu.rollbackShort") : t("commit.menu.deleteShort")}</h2>
            </header>
            <p className="nd-git-prompt-note">
              {confirm.kind === "rollback"
                ? t("commit.menu.rollbackConfirm", { path: confirm.path })
                : t("commit.menu.deleteConfirm", { path: confirm.path })}
            </p>
            <footer className="nd-git-prompt-actions">
              <button type="button" className="nd-commit-submit nd-commit-submit--secondary" onClick={() => setConfirm(null)}>
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="nd-commit-submit danger"
                onClick={runConfirmed}
              >
                {confirm.kind === "rollback" ? t("commit.menu.rollbackShort") : t("commit.menu.deleteShort")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
      {conflictFiles !== null ? (
        <ConflictsDialog
          files={conflictFiles}
          yoursLabel={conflictLabels.yours}
          theirsLabel={conflictLabels.theirs}
          sourceNote={conflictLabels.note}
          onResolve={(paths, side) => void resolveConflicts(paths, side)}
          onMarkResolved={(p) => void markConflictResolved(p)}
          onOpenFile={openConflictFile}
          onCompare={(p) => setConflictCompare(p)}
          onClose={() => setConflictFiles(null)}
        />
      ) : null}
      {conflictCompare !== null ? (
        <ConflictCompareDialog
          path={conflictCompare}
          yoursLabel={conflictLabels.yours}
          theirsLabel={conflictLabels.theirs}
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
