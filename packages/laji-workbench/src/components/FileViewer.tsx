// Monaco-backed viewer for the right-hand panel: editable file editor and a
// side-by-side `DiffEditor` for approval previews / proposed writes.
// Editors are created once per mount and disposed on unmount; content and theme
// changes update the existing models so scroll position survives re-renders.

import { useEffect, useRef } from "react";

import type { EditorContext } from "@laji/client-core/shared/model";

import { useWorkbenchHost } from "../host";
import { attachTabCompletion, editorContextFromMonaco } from "../monaco/tabCompletion";
import { languageForPath, monaco, monacoTheme } from "../monaco/setup";

const BASE_OPTIONS = {
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderWhitespace: "selection" as const,
  fontSize: 12.5,
  lineNumbersMinChars: 3,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
};

export function FileEditor({
  path,
  content,
  theme,
  line,
  endLine,
  revealSeq,
  tabCompletion = false,
  editable = true,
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
  /** When false the buffer is read-only (diff preview, truncated / binary files). */
  editable?: boolean;
  onChange?: (value: string) => void;
  onSave?: () => void;
  onEditorContext?: (ctx: EditorContext) => void;
}) {
  const { invoke } = useWorkbenchHost();
  const hostEl = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const onEditorContextRef = useRef(onEditorContext);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const applyingExternal = useRef(false);
  onEditorContextRef.current = onEditorContext;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    if (!hostEl.current) return;
    const instance = monaco.editor.create(hostEl.current, {
      ...BASE_OPTIONS,
      readOnly: !editable,
      value: content,
      language: languageForPath(path),
      theme: monacoTheme(theme),
    });
    editor.current = instance;
    const tabReg = attachTabCompletion(instance, path, tabCompletion, invoke);
    let ctxTimer: ReturnType<typeof setTimeout> | undefined;
    const pushContext = () => {
      const cb = onEditorContextRef.current;
      if (!cb) return;
      if (ctxTimer) clearTimeout(ctxTimer);
      ctxTimer = setTimeout(() => {
        cb(editorContextFromMonaco(path, instance));
      }, 120);
    };
    const selSub = instance.onDidChangeCursorSelection(pushContext);
    const modelSub = instance.onDidChangeModelContent(() => {
      if (!applyingExternal.current) onChangeRef.current?.(instance.getValue());
      pushContext();
    });
    pushContext();
    return () => {
      if (ctxTimer) clearTimeout(ctxTimer);
      selSub.dispose();
      modelSub.dispose();
      tabReg.dispose();
      instance.getModel()?.dispose();
      instance.dispose();
      editor.current = null;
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

  // The standalone theme is global to Monaco; setting it once covers both viewers.
  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(theme));
  }, [theme]);

  useEffect(() => {
    const instance = editor.current;
    if (!instance || line === undefined || line < 1) return;
    const start = line;
    const end = Math.max(start, endLine ?? line);
    instance.revealLineInCenter(start);
    instance.setSelection(new monaco.Range(start, 1, end, 1));
    onEditorContextRef.current?.(editorContextFromMonaco(path, instance));
  }, [line, endLine, revealSeq, content, path]);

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

  return <div className="nd-monaco" ref={hostEl} />;
}

export function DiffViewer({
  path,
  original,
  modified,
  theme,
}: {
  path: string | null;
  original: string;
  modified: string;
  theme: "light" | "dark";
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);

  useEffect(() => {
    if (!host.current) return;
    monaco.editor.setTheme(monacoTheme(theme));
    const instance = monaco.editor.createDiffEditor(host.current, {
      ...BASE_OPTIONS,
      readOnly: true,
      renderSideBySide: true,
      originalEditable: false,
      ignoreTrimWhitespace: false,
    });
    editor.current = instance;
    return () => {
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
  }, [theme]);

  return <div className="nd-monaco" ref={host} />;
}
