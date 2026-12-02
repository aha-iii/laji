// IDEA's "Conflicts" view (list + diff-preview layout), shared by the Git
// tool window, the topbar branch switcher, the commit tab and the dedicated
// Conflicts drawer tab: conflicted files on the left, a live ours-vs-theirs
// diff preview on the right, with Accept Yours / Theirs for the selection and
// a primary entry into the 3-way merge tool. The caller owns the data refresh.
import { useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { diffPreviewRows, type DiffRow } from "../merge3";
import { useT } from "../i18n";
import { splitPath, statusLetter, typeChip } from "./fileChip";
import { ContextMenu } from "./ContextMenu";
import type { ContextMenuItem } from "./ContextMenu";

export interface UnmergedFile {
  path: string;
  /** Porcelain unmerged code: UU AA DD AU UA DU UD. */
  status: string;
}

interface Versions {
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

interface PanelProps {
  files: UnmergedFile[];
  /** Column headers: IDEA writes "Yours (bug/5…)" / "Theirs" — pass branch names. */
  yoursLabel: string;
  theirsLabel: string;
  /** True until the first unmerged-list round-trip finishes — an empty `files`
   *  before that is "not loaded yet", not "no conflicts". */
  loading?: boolean;
  onResolve(paths: string[], side: "ours" | "theirs"): void;
  onMarkResolved(path: string): void;
  onOpenFile(path: string): void;
  /** Double-click / context menu / primary button — the caller opens the 3-way viewer. */
  onCompare(path: string): void;
  /** Injectable for tests; defaults to the real IPC. */
  fetchVersions?(path: string): Promise<Versions>;
}

const MAX_PREVIEW_ROWS = 400;

function toLines(content: string | null): string[] {
  if (content === null) return [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The list + preview + action row, without any dialog chrome — the drawer's
 *  "冲突" tab hosts this directly, the Conflicts dialog wraps it in chrome. */
export function ConflictsPanel({
  files,
  yoursLabel,
  theirsLabel,
  loading = false,
  onResolve,
  onMarkResolved,
  onOpenFile,
  onCompare,
  fetchVersions,
}: PanelProps) {
  const t = useT();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Last-clicked file; drives the diff preview. */
  const [anchor, setAnchor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [preview, setPreview] = useState<{ state: "loading" | "ok" | "error"; rows: DiffRow[] }>({
    state: "loading",
    rows: [],
  });
  // Stable across renders — a fresh lambda here would re-trigger the preview
  // effect every render ("Maximum update depth exceeded").
  const loadVersions = useMemo(
    () => fetchVersions ?? ((path: string) => window.nerve.invoke("git:conflictVersions", { path }) as Promise<Versions>),
    [fetchVersions],
  );
  const seq = useRef(0);

  // Default the selection (and thus the preview) to the first file on open.
  useEffect(() => {
    const first = files[0];
    if (first === undefined) return;
    setSelected((prev) => (prev.size === 0 ? new Set([first.path]) : prev));
    setAnchor((prev) => prev ?? first.path);
  }, [files]);

  useEffect(() => {
    if (anchor === null) {
      setPreview({ state: "loading", rows: [] });
      return;
    }
    const id = seq.current + 1;
    seq.current = id;
    setPreview({ state: "loading", rows: [] });
    loadVersions(anchor)
      .then((v) => {
        if (seq.current !== id) return;
        const rows = diffPreviewRows(toLines(v.ours), toLines(v.theirs));
        setPreview({ state: "ok", rows });
      })
      .catch(() => {
        if (seq.current !== id) return;
        setPreview({ state: "error", rows: [] });
      });
  }, [anchor, loadVersions]);

  const toggle = (path: string, additive: boolean) => {
    setSelected((prev) => {
      const next = new Set(additive ? prev : []);
      if (!additive && next.has(path) && prev.size === 1) {
        return next;
      }
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    setAnchor(path);
  };
  const targets = files.filter((f) => selected.has(f.path)).map((f) => f.path);

  const menuItems = (path: string): ContextMenuItem[] => {
    const one = selected.has(path) && targets.length > 1 ? targets : [path];
    return [
      { id: "compare", label: t("git.conflictCompare"), onClick: () => onCompare(path) },
      { id: "ours", label: t("git.acceptYours"), onClick: () => onResolve(one, "ours") },
      { id: "theirs", label: t("git.acceptTheirs"), onClick: () => onResolve(one, "theirs") },
      { id: "open", label: t("git.openConflictFile"), onClick: () => onOpenFile(path) },
      { id: "resolved", label: t("git.markResolved"), onClick: () => onMarkResolved(path) },
    ];
  };

  const shown = preview.state === "ok" ? preview.rows.slice(0, MAX_PREVIEW_ROWS) : [];
  const hiddenRows = preview.rows.length - shown.length;

  // No conflicts left: just the "none" message — no preview pane, no action
  // buttons. Before the first load finishes, show progress instead of text: an
  // empty `files` at that point means "not fetched yet", not "no conflicts", and a
  // text block swapped for rows is what makes a fast load look like a reload.
  if (files.length === 0) {
    return (
      <div className="nd-conflict-empty nd-conflict-empty--full">
        {loading ? "" : t("git.conflictNone")}
      </div>
    );
  }

  return (
    <>
      <div className="nd-conflict-body">
        <div className="nd-conflict-list" role="listbox" aria-multiselectable="true">
          {files.map((f) => {
            const { name, dir } = splitPath(f.path);
            const { letter } = statusLetter(f.status);
            const chip = typeChip(f.path);
            const isSel = selected.has(f.path);
            return (
              <div
                key={f.path}
                role="option"
                aria-selected={isSel}
                className={`nd-commit-row nd-conflict-item ${isSel ? "selected" : ""}`}
                title={`${letter} · ${f.path}`}
                onClick={(e) => toggle(f.path, e.ctrlKey || e.metaKey)}
                onDoubleClick={() => onCompare(f.path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!selected.has(f.path)) toggle(f.path, false);
                  setMenu({ x: e.clientX, y: e.clientY, path: f.path });
                }}
              >
                <button
                  type="button"
                  className="nd-commit-check"
                  aria-label={f.path}
                  aria-pressed={isSel}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(f.path, e.ctrlKey || e.metaKey);
                  }}
                >
                  {isSel ? <Icon name="check" size={11} /> : null}
                </button>
                <span className="nd-commit-type" style={{ color: chip.color }} title={`${letter} · ${f.path}`}>
                  {chip.glyph}
                </span>
                <button
                  type="button"
                  className="nd-commit-file"
                  title={`${letter} · ${f.path}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    // Same as the commit tab: clicking a conflict file opens
                    // the 3-way merge view (checkbox stays the bulk selector).
                    onCompare(f.path);
                  }}
                >
                  <span className="nd-commit-name nd-commit-name--conflict">{name}</span>
                  {dir !== "" ? <span className="nd-commit-dir">{dir}</span> : null}
                </button>
                <button
                  type="button"
                  className="nd-commit-preview"
                  aria-label={t("commit.previewDiff")}
                  title={t("commit.previewDiff")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCompare(f.path);
                  }}
                >
                  <Icon name="eye" size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="nd-conflict-preview">
          <div className="nd-conflict-preview-head">
            <span className="nd-cmp-legend">
              <span className="nd-cmp-swatch sw-ours" />
              {yoursLabel}
            </span>
            <span className="nd-cmp-legend">
              <span className="nd-cmp-swatch sw-theirs" />
              {theirsLabel}
            </span>
          </div>
          <div className="nd-conflict-diff">
            {preview.state === "loading" ? (
              <div className="nd-conflict-preview-msg">{anchor === null ? t("git.conflictPreviewHint") : "…"}</div>
            ) : preview.state === "error" ? (
              <div className="nd-conflict-preview-msg">{t("git.conflictPreviewError")}</div>
            ) : shown.length === 0 ? (
              <div className="nd-conflict-preview-msg">{t("git.conflictPreviewHint")}</div>
            ) : (
              shown.map((r, i) =>
                r.kind === "gap" ? (
                  <div key={i} className="nd-conflict-line gap">
                    <span className="nd-conflict-ln">…</span>
                    <span className="nd-conflict-txt" />
                  </div>
                ) : (
                  <div key={i} className={`nd-conflict-line ${r.kind}`}>
                    <span className="nd-conflict-ln">{r.no}</span>
                    <span className="nd-conflict-txt">
                      {r.kind === "del" ? "-" : r.kind === "add" ? "+" : ""}
                      {r.text}
                    </span>
                  </div>
                ),
              )
            )}
            {hiddenRows > 0 ? (
              <div className="nd-conflict-line gap">
                <span className="nd-conflict-ln">…</span>
                <span className="nd-conflict-txt">{t("git.conflictDiffMore", { n: hiddenRows })}</span>
              </div>
            ) : null}
          </div>
        </div>
      </div>
      <footer className="nd-git-prompt-actions">
        <span className="nd-conflict-selcount">
          {targets.length > 0 ? t("git.conflictSelected", { n: targets.length, total: files.length }) : ""}
        </span>
        <button
          type="button"
          className="nd-commit-submit nd-commit-submit--secondary"
          disabled={targets.length === 0}
          onClick={() => onResolve(targets, "theirs")}
        >
          {t("git.acceptTheirs")}
        </button>
        <button
          type="button"
          className="nd-commit-submit nd-commit-submit--secondary"
          disabled={targets.length === 0}
          onClick={() => onResolve(targets, "ours")}
        >
          {t("git.acceptYours")}
        </button>
        <button
          type="button"
          className="nd-commit-submit nd-commit-submit--secondary"
          disabled={anchor === null}
          onClick={() => {
            if (anchor !== null) onOpenFile(anchor);
          }}
        >
          {t("git.openConflictFile")}
        </button>
        <button
          type="button"
          className="nd-commit-submit nd-commit-submit--primary"
          disabled={anchor === null}
          onClick={() => {
            if (anchor !== null) onCompare(anchor);
          }}
        >
          {t("git.conflictOpenMerge")}
        </button>
      </footer>
      {menu !== null ? (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.path)} onClose={() => setMenu(null)} />
      ) : null}
    </>
  );
}

interface Props extends PanelProps {
  onClose(): void;
  /** One-line description of the in-progress operation that caused these conflicts
   *  ("正在合并 X → Y", "正在应用暂存的本地改动（来自 Z）"); null hides the row. */
  sourceNote?: string | null;
}

/** The modal dialog wrapper around {@link ConflictsPanel}. */
export function ConflictsDialog({
  files,
  yoursLabel,
  theirsLabel,
  onResolve,
  onMarkResolved,
  onOpenFile,
  onCompare,
  onClose,
  fetchVersions,
}: Props) {
  const t = useT();
  return (
    <div className="nd-overlay nd-overlay-center nd-conflict-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-git-prompt-dialog nd-conflict-dialog"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-mcp-dialog-head">
          <h2>{t("git.conflicts")}</h2>
          <button type="button" className="icon-btn nd-push-close" aria-label={t("git.cancel")} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </header>
        <p className="nd-git-prompt-note">{t("git.conflictsNote")}</p>
        <ConflictsPanel
          files={files}
          yoursLabel={yoursLabel}
          theirsLabel={theirsLabel}
          onResolve={onResolve}
          onMarkResolved={onMarkResolved}
          onOpenFile={onOpenFile}
          onCompare={onCompare}
          fetchVersions={fetchVersions}
        />
      </div>
    </div>
  );
}
