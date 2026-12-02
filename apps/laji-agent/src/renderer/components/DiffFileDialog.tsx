// In-place modal diff (IDEA-style): EVERY "show me this file's diff" entry point
// funnels here — Git log details, push dialog, Commit tool window, and the
// activity stream (`vscode.diff` / Write links pushed by the session) — instead
// of opening a diff document in the Changes tool window.
// Modified/deleted → side-by-side diff; added → single-pane readonly view.

import { useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useDialogDrag } from "../hooks/useDialogDrag";
import { useT } from "../i18n";
import { editorScheme, type monaco } from "../monaco/setup";
import { registerDiffDialog } from "./diffDialogBus";
import { DiffViewer, FileEditor } from "./FileViewer";

export interface DiffFileDialogData {
  /** Slash path of the file (header shows basename + gray dir hint). */
  path: string;
  original: string;
  modified: string;
  /** Added file → only the new content exists, so show one pane (IDEA does). */
  added?: boolean;
  /** Header fallback when the pushed diff carries no path (raw previews). */
  title?: string;
}

function currentTheme(): "light" | "dark" {
  return editorScheme();
}

/** One dialog instance for the whole window; all entry points call
 *  `openGlobalDiff` from ./diffDialogBus (kept there so this file stays a
 *  Fast-Refresh-clean component module). */
export function GlobalDiffDialog() {
  const [file, setFile] = useState<DiffFileDialogData | null>(null);
  useEffect(() => registerDiffDialog((next) => setFile(next as DiffFileDialogData)), []);
  return <DiffFileDialog file={file} onClose={() => setFile(null)} />;
}

export function DiffFileDialog({ file, onClose }: { file: DiffFileDialogData | null; onClose(): void }) {
  const t = useT();
  const drag = useDialogDrag();
  /** IDEA shows "1 difference" in the dialog title bar; computed by DiffViewer. */
  const [diffCount, setDiffCount] = useState<number | null>(null);
  const diffEditor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);

  /** IDEA's ↑↓ (F7 / Shift+F7): jump between changed regions. Monaco's diffReview
   *  action isn't exposed on IStandaloneDiffEditor typings, so walk the changes
   *  relative to the modified editor's cursor and reveal the target line. */
  const jumpDiff = (dir: "next" | "prev") => {
    const editor = diffEditor.current;
    if (!editor) return;
    const changes = (editor.getLineChanges() ?? []).slice()
      .sort((a, b) => a.modifiedStartLineNumber - b.modifiedStartLineNumber);
    if (changes.length === 0) return;
    const mod = editor.getModifiedEditor();
    const current = mod.getPosition()?.lineNumber ?? 0;
    let target = dir === "next" ? changes[0] : changes[changes.length - 1];
    if (dir === "next") {
      for (const ch of changes) {
        if (ch.modifiedStartLineNumber > current) {
          target = ch;
          break;
        }
      }
    } else {
      for (let i = changes.length - 1; i >= 0; i -= 1) {
        const ch = changes[i];
        if (ch !== undefined && ch.modifiedStartLineNumber < current) {
          target = ch;
          break;
        }
      }
    }
    const line = Math.max(target?.modifiedStartLineNumber ?? 1, 1);
    mod.revealLineInCenter(line);
    mod.setPosition({ lineNumber: line, column: 1 });
  };

  useEffect(() => {
    setDiffCount(null);
  }, [file]);

  useEffect(() => {
    if (file === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "F7") {
        e.preventDefault();
        jumpDiff(e.shiftKey ? "prev" : "next");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, onClose]);

  if (file === null) return null;
  const norm = file.path.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  const name = norm === "" ? (file.title ?? "diff") : slash >= 0 ? norm.slice(slash + 1) : norm;
  const dir = slash >= 0 ? norm.slice(0, slash) : "";
  // git models add/delete as a diff against "nothing", so a brand-new file is one
  // big added hunk ("1 difference") and a deleted one one big removed hunk — the
  // empty side is just how the diff renderer draws "nothing was here". Callers may
  // not know the status, so derive it from the payloads as well.
  const added = file.added === true || (file.original === "" && file.modified !== "");
  const deleted = !added && file.original !== "" && file.modified === "";
  const navDisabled = diffCount === null || diffCount === 0;
  return (
    <div className="nd-overlay nd-overlay-center nd-diffdlg-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-diffdlg"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-diffdlg-head" {...drag}>
          <Icon name="diff" size={14} />
          <span className="nd-diffdlg-name">{name}</span>
          {dir !== "" ? <span className="nd-diffdlg-dir">({dir})</span> : null}
          <div className="nd-diffdlg-right">
            <button
              type="button"
              className="icon-btn nd-diffdlg-navbtn"
              title="Shift+F7"
              aria-label={t("git.prevDiff")}
              disabled={navDisabled}
              onClick={() => jumpDiff("prev")}
            >
              <span className="nd-diffdlg-chev up">
                <Icon name="chevron" size={11} />
              </span>
            </button>
            <button
              type="button"
              className="icon-btn nd-diffdlg-navbtn"
              title="F7"
              aria-label={t("git.nextDiff")}
              disabled={navDisabled}
              onClick={() => jumpDiff("next")}
            >
              <span className="nd-diffdlg-chev down">
                <Icon name="chevron" size={11} />
              </span>
            </button>
            {added ? (
              <span className="nd-diffdlg-count">{t("git.diffAdded")}</span>
            ) : deleted ? (
              <span className="nd-diffdlg-count">{t("git.diffDeleted")}</span>
            ) : diffCount !== null ? (
              <span className="nd-diffdlg-count">{t("git.diffChanges", { count: diffCount })}</span>
            ) : null}
            <button type="button" className="icon-btn nd-push-close" onClick={onClose}>
              <Icon name="x" size={15} />
            </button>
          </div>
        </header>
        <div className="nd-diffdlg-body">
          {added ? (
            <FileEditor path={file.path} content={file.modified} theme={currentTheme()} addedHighlight />
          ) : (
            <DiffViewer
              path={file.path}
              original={file.original}
              modified={file.modified}
              theme={currentTheme()}
              onDiffCount={setDiffCount}
              onEditorReady={(editor) => {
                diffEditor.current = editor;
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
