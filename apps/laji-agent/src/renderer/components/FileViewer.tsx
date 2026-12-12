// Monaco-backed viewer for the right-hand panel: an editable file editor (the
// main window can now write files back, same as the Editor window) and a
// side-by-side `DiffEditor` for approval previews / proposed writes.
// Editors are created once per mount and disposed on unmount; content and theme
// changes update the existing models so scroll position survives re-renders.

import { useEffect, useMemo, useRef, useState } from "react";

import type { EditorContext } from "@laji/client-core/shared/model";
import {
  addFileComment,
  formatLineRange,
  removeFileComment,
  updateFileComment,
  useFileComments,
  type FileComment,
} from "@nerve-ext/webview/file-comments";

import { attachTabCompletion, editorContextFromMonaco } from "../monaco/tabCompletion";
import { languageForPath, monaco, monacoTheme, useEditorScheme } from "../monaco/setup";

const COMMON_OPTIONS = {
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderWhitespace: "selection" as const,
  fontSize: 13,
  lineNumbersMinChars: 3,
  /* VS Code defaults the current-line highlight to the full width. */
  renderLineHighlight: "all" as const,
  smoothScrolling: true,
  scrollbar: {
    verticalScrollbarSize: 10,
    horizontalScrollbarSize: 10,
    useShadows: false,
    verticalHasArrows: false,
    horizontalHasArrows: false,
  },
};

export function FileEditor({
  path,
  content,
  theme,
  line,
  endLine,
  revealSeq,
  tabCompletion = false,
  editable = false,
  addedHighlight = false,
  onChange,
  onSave,
  onEditorContext,
}: {
  path: string;
  content: string;
  theme: "light" | "dark";
  line?: number;
  endLine?: number;
  revealSeq?: number;
  tabCompletion?: boolean;
  /** When false the buffer is read-only (dialog previews; FilesTab passes true). */
  editable?: boolean;
  /** Whole buffer is an insertion (added-file diff pane) → full-line green tint on every content line. */
  addedHighlight?: boolean;
  onChange?: (value: string) => void;
  onSave?: () => void;
  onEditorContext?: (ctx: EditorContext) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const stampCol = useRef<{ ed: monaco.editor.IStandaloneCodeEditor; col: monaco.editor.IEditorDecorationsCollection } | null>(null);
  const commentCol = useRef<{ ed: monaco.editor.IStandaloneCodeEditor; col: monaco.editor.IEditorDecorationsCollection } | null>(null);
  const commentZones = useRef<string[]>([]);
  const onEditorContextRef = useRef(onEditorContext);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const applyingExternal = useRef(false);
  // 主题/皮肤挂在 <html> dataset 上不触发重渲染；订阅后皮肤切换才能即时重应用 Monaco 主题。
  const scheme = useEditorScheme();
  const allComments = useFileComments();
  const fileComments = useMemo(() => allComments.filter((c) => c.path === path), [allComments, path]);

  const [selAnchor, setSelAnchor] = useState<{
    startLine: number;
    endLine: number;
    snippet: string;
    top: number;
    left: number;
  } | null>(null);
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [editingComment, setEditingComment] = useState<FileComment | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  const commentOpenRef = useRef(false);
  commentOpenRef.current = commentOpen;

  onEditorContextRef.current = onEditorContext;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    if (!host.current) return;
    const instance = monaco.editor.create(host.current, {
      ...COMMON_OPTIONS,
      readOnly: !editable,
      value: content,
      language: languageForPath(path),
      theme: monacoTheme(theme),
      /* Plain file viewer: no diff decorations wanted. */
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
    });
    editor.current = instance;
    const tabReg = attachTabCompletion(instance, path, tabCompletion);
    let ctxTimer: ReturnType<typeof setTimeout> | undefined;
    const pushContext = () => {
      const cb = onEditorContextRef.current;
      if (!cb) return;
      if (ctxTimer) clearTimeout(ctxTimer);
      ctxTimer = setTimeout(() => {
        cb(editorContextFromMonaco(path, instance));
      }, 120);
    };
    const updateSelectionAnchor = () => {
      if (commentOpenRef.current) return;
      const sel = instance.getSelection();
      const model = instance.getModel();
      if (!sel || sel.isEmpty() || !model) {
        setSelAnchor(null);
        return;
      }
      const snippet = model.getValueInRange(sel);
      if (!snippet.trim()) {
        setSelAnchor(null);
        return;
      }
      const pos = instance.getScrolledVisiblePosition(sel.getEndPosition());
      const hostRect = host.current?.getBoundingClientRect();
      if (!pos || !hostRect) {
        setSelAnchor(null);
        return;
      }
      setSelAnchor({
        startLine: sel.startLineNumber,
        endLine: sel.endLineNumber,
        snippet: snippet.slice(0, 1200),
        top: Math.max(8, Math.min(hostRect.height - 36, pos.top + pos.height + 4)),
        left: Math.max(12, Math.min(hostRect.width - 120, pos.left)),
      });
    };
    const selSub = instance.onDidChangeCursorSelection(() => {
      pushContext();
      updateSelectionAnchor();
    });
    const scrollSub = instance.onDidScrollChange(() => {
      if (!commentOpenRef.current) setSelAnchor(null);
    });
    const layoutSub = instance.onDidLayoutChange(() => {
      setLayoutTick((t) => t + 1);
    });
    const ro = new ResizeObserver(() => {
      setLayoutTick((t) => t + 1);
    });
    ro.observe(host.current);
    const modelSub = instance.onDidChangeModelContent(() => {
      if (!applyingExternal.current) onChangeRef.current?.(instance.getValue());
      pushContext();
    });
    pushContext();
    return () => {
      if (ctxTimer) clearTimeout(ctxTimer);
      selSub.dispose();
      scrollSub.dispose();
      layoutSub.dispose();
      ro.disconnect();
      modelSub.dispose();
      tabReg.dispose();
      instance.getModel()?.dispose();
      instance.dispose();
      editor.current = null;
      stampCol.current = null;
      commentCol.current = null;
      commentZones.current = [];
    };
    // The editor is created once per mount; content, language and theme are
    // applied to the live instance by the effects below.
  }, []);

  useEffect(() => {
    const instance = editor.current;
    if (!instance) return;
    instance.updateOptions({ readOnly: !editable });
  }, [editable]);

  useEffect(() => {
    const model = editor.current?.getModel();
    if (!model) return;
    applyingExternal.current = true;
    if (model.getValue() !== content) model.setValue(content);
    applyingExternal.current = false;
    monaco.editor.setModelLanguage(model, languageForPath(path));
  }, [path, content]);

  useEffect(() => {
    const model = editor.current?.getModel();
    const instance = editor.current;
    if (!instance || !model) return;
    /* The collection belongs to ONE editor instance: StrictMode (and any
       remount) disposes the first editor, and a collection created on it keeps
       `set()` a silent no-op forever. Recreate whenever the instance changes. */
    if (stampCol.current === null || stampCol.current.ed !== instance) {
      stampCol.current?.col.clear();
      stampCol.current = { ed: instance, col: instance.createDecorationsCollection() };
    }
    const col = stampCol.current.col;
    if (!addedHighlight) {
      col.clear();
      instance.updateOptions({ lineDecorationsWidth: 10 });
      return;
    }
    /* Room for the gutter mark (same as DiffViewer). */
    instance.updateOptions({ lineDecorationsWidth: 14 });
    /* Paint content lines only — the phantom line after a trailing newline is
       not part of the insertion (matches the diff editor's rendering). */
    const count = model.getLineCount();
    const last = content.endsWith("\n") || content === "" ? count - 1 : count;
    const decos: monaco.editor.IModelDeltaDecoration[] = [];
    for (let i = 1; i <= last; i += 1) {
      decos.push({
        range: new monaco.Range(i, 1, i, 1),
        options: {
          /* isWholeLine → class lands on the line element, background spans the full width. */
          isWholeLine: true,
          className: "nd-added-line",
          linesDecorationsClassName: "nd-diff-mark add",
        },
      });
    }
    col.set(decos);
  }, [addedHighlight, content]);

  useEffect(() => {
    const instance = editor.current;
    if (!instance) return;
    if (!commentCol.current || commentCol.current.ed !== instance) {
      commentCol.current = { ed: instance, col: instance.createDecorationsCollection() };
    }
    const decos: monaco.editor.IModelDeltaDecoration[] = fileComments.map((c) => ({
      range: new monaco.Range(c.startLine, 1, c.endLine, 1),
      options: {
        isWholeLine: true,
        className: "nd-commented-line",
        linesDecorationsClassName: "nd-comment-gutter",
        hoverMessage: { value: `**${formatLineRange(c.startLine, c.endLine)}**: ${c.comment}` },
      },
    }));
    commentCol.current.col.set(decos);

    const openEditComment = (c: FileComment) => {
      const pos = instance.getScrolledVisiblePosition({ lineNumber: c.endLine, column: 1 });
      const hostRect = host.current?.getBoundingClientRect();
      const top = pos && hostRect ? Math.max(12, Math.min(hostRect.height - 150, pos.top + pos.height + 6)) : 48;
      setEditingComment(c);
      setSelAnchor({
        startLine: c.startLine,
        endLine: c.endLine,
        snippet: c.snippet,
        top,
        left: 16,
      });
      setCommentDraft(c.comment);
      setCommentOpen(true);
    };

    const layout = instance.getLayoutInfo();
    const hostWidth = host.current?.clientWidth || layout.width;
    const zoneWidth = Math.max(160, hostWidth - layout.contentLeft - layout.verticalScrollbarWidth - 10);
    instance.changeViewZones((accessor) => {
      for (const id of commentZones.current) accessor.removeZone(id);
      commentZones.current = [];
      for (const c of fileComments) {
        const domNode = document.createElement("div");
        domNode.className = "nd-code-inline-zone";

        const card = document.createElement("div");
        card.className = "nd-code-inline-card";
        card.style.width = `${zoneWidth}px`;
        card.style.maxWidth = `${zoneWidth}px`;

        const badge = document.createElement("span");
        badge.className = "nd-code-inline-badge";
        badge.textContent = formatLineRange(c.startLine, c.endLine);

        const body = document.createElement("span");
        body.className = "nd-code-inline-text";
        body.textContent = c.comment;
        body.title = "点击修改批注";
        body.onclick = (e) => {
          e.stopPropagation();
          openEditComment(c);
        };

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "nd-code-inline-edit";
        editBtn.title = "修改批注";
        editBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
        editBtn.onpointerdown = (e) => e.stopPropagation();
        editBtn.onmousedown = (e) => e.stopPropagation();
        editBtn.onclick = (e) => {
          e.stopPropagation();
          openEditComment(c);
        };

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "nd-code-inline-del";
        delBtn.title = "删除批注";
        delBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
        delBtn.onpointerdown = (e) => e.stopPropagation();
        delBtn.onmousedown = (e) => e.stopPropagation();
        delBtn.onclick = (e) => {
          e.stopPropagation();
          removeFileComment(c.id);
        };

        card.append(badge, body, editBtn, delBtn);
        domNode.append(card);

        const charsPerLine = Math.max(24, Math.floor((zoneWidth - 150) / 7.5));
        const wrappedLines = c.comment
          .split("\n")
          .reduce((sum, ln) => sum + Math.max(1, Math.ceil(ln.length / charsPerLine)), 0);
        const zoneId = accessor.addZone({
          afterLineNumber: Math.max(1, c.endLine),
          heightInPx: 22 + wrappedLines * 18,
          domNode,
          suppressMouseDown: true,
        });
        commentZones.current.push(zoneId);
      }
    });
  }, [fileComments, content, path, layoutTick]);

  useEffect(() => {
    setCommentOpen(false);
    setCommentDraft("");
    setEditingComment(null);
    setSelAnchor(null);
  }, [path]);

  // The standalone theme is global to Monaco; setting it once covers both viewers.
  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(theme));
  }, [theme, scheme]);

  useEffect(() => {
    const instance = editor.current;
    if (!instance || !editable || !onSaveRef.current) return;
    const action = instance.addAction({
      id: "nerve-save",
      label: "Save",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => {
        onSaveRef.current?.();
      },
    });
    return () => action.dispose();
  }, [editable, path]);

  useEffect(() => {
    const instance = editor.current;
    if (!instance || line === undefined || line < 1) return;
    const start = line;
    const end = Math.max(start, endLine ?? line);
    instance.revealLineInCenter(start);
    instance.setSelection(new monaco.Range(start, 1, end, 1));
    onEditorContextRef.current?.(editorContextFromMonaco(path, instance));
  }, [line, endLine, revealSeq, content, path]);

  const submitComment = () => {
    const text = commentDraft.trim();
    if (!text) return;
    if (editingComment) {
      updateFileComment(editingComment.id, text);
    } else if (selAnchor) {
      addFileComment({
        path,
        startLine: selAnchor.startLine,
        endLine: selAnchor.endLine,
        snippet: selAnchor.snippet,
        comment: text,
      });
    }
    setCommentOpen(false);
    setCommentDraft("");
    setEditingComment(null);
    setSelAnchor(null);
  };

  return (
    <div className="nd-monaco-wrap">
      <div className="nd-monaco" ref={host} />
      {selAnchor && !commentOpen ? (
        <button
          type="button"
          className="nd-code-comment-pill"
          style={{ top: selAnchor.top, left: selAnchor.left }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setEditingComment(null);
            setCommentDraft("");
            setCommentOpen(true);
          }}
        >
          + 添加批注
        </button>
      ) : null}
      {selAnchor && commentOpen ? (
        <div
          className="nd-code-comment-popover"
          style={{ top: Math.min(selAnchor.top, 260) }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setCommentOpen(false);
              setEditingComment(null);
            } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              submitComment();
            }
          }}
        >
          <div className="nd-code-comment-meta">
            <span>{formatLineRange(selAnchor.startLine, selAnchor.endLine)}</span>
            {editingComment ? <span> · 修改批注</span> : null}
          </div>
          <textarea
            className="nd-code-comment-input"
            rows={2}
            autoFocus
            placeholder="输入对这段代码的修改意见（⌘+Enter 添加）"
            value={commentDraft}
            onChange={(e) => setCommentDraft(e.target.value)}
          />
          <div className="nd-code-comment-actions">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setCommentOpen(false);
                setEditingComment(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!commentDraft.trim()}
              onClick={submitComment}
            >
              {editingComment ? "保存修改" : "Add Comment"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** IDEA-style gutter change markers: one small colored bar per changed block —
 *  green = inserted (modified side), red = deleted (original side), gray =
 *  modified (both sides). Clicking a marker navigates to that change. */
function edgeDeco(line: number, kind: "add" | "del" | "mod"): monaco.editor.IModelDeltaDecoration {
  return {
    range: new monaco.Range(line, 1, line, 1),
    options: { linesDecorationsClassName: `nd-diff-mark ${kind}` },
  };
}

export function DiffViewer({
  path,
  original,
  modified,
  theme,
  onDiffCount,
  onEditorReady,
}: {
  path: string | null;
  original: string;
  modified: string;
  theme: "light" | "dark";
  /** Number of changed regions, reported after each diff computation (IDEA's "1 difference"). */
  onDiffCount?: (count: number) => void;
  /** The diff editor instance, for callers that drive navigation (F7 etc.). */
  onEditorReady?: (editor: monaco.editor.IStandaloneDiffEditor | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const onDiffCountRef = useRef(onDiffCount);
  onDiffCountRef.current = onDiffCount;
  const onEditorReadyRef = useRef(onEditorReady);
  onEditorReadyRef.current = onEditorReady;
  const scheme = useEditorScheme();

  useEffect(() => {
    if (!host.current) return;
    monaco.editor.setTheme(monacoTheme(theme));
    const instance = monaco.editor.createDiffEditor(host.current, {
      ...COMMON_OPTIONS,
      renderSideBySide: true,
      originalEditable: false,
      /* Pure viewer (commit/push/preview diffs — every entry funnels through
         DiffFileDialog): both sides read-only. Without this Monaco shows its
         "copy changed lines across" arrows and lets the user type — that is
         merge/conflict behaviour, wrong for a diff view (user regression). */
      readOnly: true,
      domReadOnly: true,
      ignoreTrimWhitespace: false,
      enableSplitViewResizing: true,
      /* IDEA parity: full-line backgrounds (theme), +/− gutter indicators and
         colored overview-ruler marks on the scrollbar edge. */
      renderIndicators: true,
      renderOverviewRuler: true,
      overviewRulerLanes: 2,
      hideCursorInOverviewRuler: true,
      /* Room for the clickable edge change markers (nd-diff-mark). */
      lineDecorationsWidth: 14,
    });
    editor.current = instance;
    onEditorReadyRef.current?.(instance);

    const origEditor = instance.getOriginalEditor();
    const modEditor = instance.getModifiedEditor();
    const origCol = origEditor.createDecorationsCollection();
    const modCol = modEditor.createDecorationsCollection();

    /** Jump to the change nearest `line` on the clicked side. */
    const jumpToChange = (fromOriginal: boolean, line: number) => {
      const changes = instance.getLineChanges() ?? [];
      let best: monaco.editor.ILineChange | undefined;
      let bestDist = Number.MAX_VALUE;
      for (const ch of changes) {
        const start = fromOriginal ? ch.originalStartLineNumber : ch.modifiedStartLineNumber;
        const rawEnd = fromOriginal ? ch.originalEndLineNumber : ch.modifiedEndLineNumber;
        const end = Math.max(rawEnd, start);
        const dist = line < start ? start - line : line > end ? line - end : 0;
        if (dist < bestDist) {
          bestDist = dist;
          best = ch;
        }
      }
      const target = best?.modifiedStartLineNumber ?? 0;
      if (target < 1) return;
      modEditor.revealLineInCenter(target);
      modEditor.setPosition({ lineNumber: target, column: 1 });
    };

    const applyEdgeMarks = () => {
      const changes = instance.getLineChanges() ?? [];
      onDiffCountRef.current?.(changes.length);
      const origDecos: monaco.editor.IModelDeltaDecoration[] = [];
      const modDecos: monaco.editor.IModelDeltaDecoration[] = [];
      for (const ch of changes) {
        if (ch.originalEndLineNumber === 0) {
          /* Insertion → green bar on the modified side only. */
          modDecos.push(edgeDeco(ch.modifiedStartLineNumber, "add"));
        } else if (ch.modifiedEndLineNumber === 0) {
          /* Deletion → red bar on the original side only. */
          origDecos.push(edgeDeco(ch.originalStartLineNumber, "del"));
        } else {
          /* Modified in place → gray bars on both sides. */
          origDecos.push(edgeDeco(ch.originalStartLineNumber, "mod"));
          modDecos.push(edgeDeco(ch.modifiedStartLineNumber, "mod"));
        }
      }
      origCol.set(origDecos);
      modCol.set(modDecos);
    };

    const diffSub = instance.onDidUpdateDiff(applyEdgeMarks);
    applyEdgeMarks();

    const clicks: monaco.IDisposable[] = [];
    for (const ed of [origEditor, modEditor]) {
      clicks.push(
        ed.onMouseDown((e) => {
          if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS) return;
          const line = e.target.position?.lineNumber ?? e.target.range?.startLineNumber;
          if (line === undefined || line === null) return;
          jumpToChange(ed === origEditor, line);
        }),
      );
    }

    return () => {
      clicks.forEach((c) => c.dispose());
      diffSub.dispose();
      onEditorReadyRef.current?.(null);
      const model = instance.getModel();
      instance.dispose();
      model?.original.dispose();
      model?.modified.dispose();
      editor.current = null;
    };
    // Created once per mount; the models are swapped by the effect below.
  }, []);

  useEffect(() => {
    const instance = editor.current;
    if (!instance) return;
    const language = languageForPath(path ?? "preview.txt");
    const previous = instance.getModel();
    instance.setModel({
      original: monaco.editor.createModel(original, language),
      modified: monaco.editor.createModel(modified, language),
    });
    previous?.original.dispose();
    previous?.modified.dispose();
  }, [path, original, modified]);

  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(theme));
  }, [theme, scheme]);

  const submitComment = () => {
    const text = commentDraft.trim();
    if (!text) return;
    if (editingComment) {
      updateFileComment(editingComment.id, text);
    } else if (selAnchor) {
      addFileComment({
        path,
        startLine: selAnchor.startLine,
        endLine: selAnchor.endLine,
        snippet: selAnchor.snippet,
        comment: text,
      });
    }
    setCommentOpen(false);
    setCommentDraft("");
    setEditingComment(null);
    setSelAnchor(null);
  };

  return (
    <div className="nd-monaco-wrap">
      <div className="nd-monaco" ref={host} />
      {selAnchor && !commentOpen ? (
        <button
          type="button"
          className="nd-code-comment-pill"
          style={{ top: selAnchor.top, left: selAnchor.left }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setEditingComment(null);
            setCommentDraft("");
            setCommentOpen(true);
          }}
        >
          + 添加批注
        </button>
      ) : null}
      {selAnchor && commentOpen ? (
        <div
          className="nd-code-comment-popover"
          style={{ top: Math.min(selAnchor.top, 260) }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setCommentOpen(false);
              setEditingComment(null);
            } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              submitComment();
            }
          }}
        >
          <div className="nd-code-comment-meta">
            <span>{formatLineRange(selAnchor.startLine, selAnchor.endLine)}</span>
            {editingComment ? <span> · 修改批注</span> : null}
          </div>
          <textarea
            className="nd-code-comment-input"
            rows={2}
            autoFocus
            placeholder="输入对这段代码的修改意见（⌘+Enter 添加）"
            value={commentDraft}
            onChange={(e) => setCommentDraft(e.target.value)}
          />
          <div className="nd-code-comment-actions">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setCommentOpen(false);
                setEditingComment(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!commentDraft.trim()}
              onClick={submitComment}
            >
              {editingComment ? "保存修改" : "Add Comment"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
