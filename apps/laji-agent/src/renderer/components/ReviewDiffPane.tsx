// Monaco diff editor for one file inside the run-review view. Mirrors what the
// workbench multi-diff editor gives you: read-only both sides, word-level
// highlighting, an overview ruler, and collapsed unchanged regions with the
// "N hidden lines" chip (VS Code 1.8x behaviour) instead of our own gap rows.

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";

import { languageForPath, monaco, monacoTheme, useEditorScheme } from "../monaco/setup";

export interface ReviewDiffHandle {
  /** Jump to the next (1) or previous (-1) change; wraps around like VS Code. */
  goToChange(dir: 1 | -1): void;
  /** Select the first change — used when a file becomes active from the list. */
  revealFirstChange(): void;
}

export interface ReviewDiffPaneProps {
  path: string;
  original: string;
  modified: string;
  sideBySide: boolean;
  /** Pane height in px; derived from the change size by the caller. Omitted →
   *  the pane fills its flex-column parent (single-file view in the changes panel). */
  height?: number;
  theme: "light" | "dark";
  handleRef?: Ref<ReviewDiffHandle>;
}

export function ReviewDiffPane({
  path,
  original,
  modified,
  sideBySide,
  height,
  theme,
  handleRef,
}: ReviewDiffPaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const scheme = useEditorScheme();

  useEffect(() => {
    if (!host.current) return;
    const instance = monaco.editor.createDiffEditor(host.current, {
      automaticLayout: true,
      originalEditable: false,
      readOnly: true,
      domReadOnly: true,
      renderSideBySide: sideBySide,
      /* The toggle above is authoritative — Monaco's own "panel got narrow,
         flip to inline" heuristic would silently contradict it. */
      useInlineViewWhenSpaceIsLimited: false,
      renderIndicators: true,
      renderOverviewRuler: true,
      overviewRulerLanes: 2,
      hideCursorInOverviewRuler: true,
      diffWordWrap: "off",
      ignoreTrimWhitespace: false,
      enableSplitViewResizing: true,
      lineNumbersMinChars: 3,
      fontSize: 13,
      scrollBeyondLastLine: false,
      hideUnchangedRegions: {
        enabled: true,
        contextLineCount: 3,
        minimumLineCount: 3,
        revealLineCount: 20,
      },
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    });
    editor.current = instance;
    return () => {
      const model = instance.getModel();
      instance.dispose();
      model?.original.dispose();
      model?.modified.dispose();
      editor.current = null;
    };
    // Created once per mount; `sideBySide` is applied by the effect below.
  }, []);

  useEffect(() => {
    const instance = editor.current;
    if (!instance) return;
    const language = languageForPath(path || "preview.txt");
    const previous = instance.getModel();
    instance.setModel({
      original: monaco.editor.createModel(original, language),
      modified: monaco.editor.createModel(modified, language),
    });
    previous?.original.dispose();
    previous?.modified.dispose();
  }, [path, original, modified]);

  useEffect(() => {
    editor.current?.updateOptions({ renderSideBySide: sideBySide });
  }, [sideBySide]);

  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(theme));
  }, [theme, scheme]);

  useImperativeHandle(
    handleRef,
    () => {
      /** Modified-side line of the change nearest to the cursor in `dir`. */
      const step = (dir: 1 | -1): number | null => {
        const instance = editor.current;
        if (!instance) return null;
        const changes = instance.getLineChanges() ?? [];
        if (changes.length === 0) return null;
        const starts = changes
          .map((c) => Math.max(c.modifiedStartLineNumber, 1))
          .sort((a, b) => a - b);
        const current = instance.getModifiedEditor().getPosition()?.lineNumber ?? 1;
        if (dir > 0) return starts.find((line) => line > current) ?? starts[0]!;
        for (let i = starts.length - 1; i >= 0; i -= 1) {
          if (starts[i]! < current) return starts[i]!;
        }
        return starts[starts.length - 1]!;
      };
      const jump = (target: number | null) => {
        const instance = editor.current;
        if (!instance || target === null) return;
        const side = instance.getModifiedEditor();
        side.revealLineInCenter(target);
        side.setPosition({ lineNumber: target, column: 1 });
      };
      return {
        goToChange: (dir) => jump(step(dir)),
        revealFirstChange: () => {
          const changes = editor.current?.getLineChanges() ?? [];
          const first = changes[0];
          if (first) jump(Math.max(first.modifiedStartLineNumber, 1));
        },
      };
    },
    [],
  );

  return (
    <div
      className={`nd-monaco nd-review-diff-pane${height === undefined ? " nd-review-diff-pane-fill" : ""}`}
      style={height === undefined ? undefined : { height }}
      ref={host}
    />
  );
}
