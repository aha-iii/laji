// Monaco JSON editor for MCP connector snippets (Cursor single-key shape).

import { useEffect, useRef } from "react";

import { monaco, monacoTheme } from "../monaco/setup";

export function JsonEditor({
  value,
  onChange,
  readOnly = false,
  theme = document.documentElement.dataset.theme === "light" ? "light" : "dark",
}: {
  value: string;
  onChange?(text: string): void;
  readOnly?: boolean;
  theme?: "light" | "dark";
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const changing = useRef(false);

  useEffect(() => {
    if (!host.current) return;
    const instance = monaco.editor.create(host.current, {
      value,
      // monaco-editor 0.56 has no `languages/definitions/json`; JS tokenizer is close enough for MCP JSON snippets.
      language: "javascript",
      theme: monacoTheme(theme),
      readOnly,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: "on",
      fontSize: 13,
      lineNumbers: "on",
      automaticLayout: true,
      tabSize: 2,
    });
    editor.current = instance;
    if (onChange) {
      instance.onDidChangeModelContent(() => {
        if (changing.current) return;
        onChange(instance.getValue());
      });
    }
    return () => {
      instance.dispose();
      editor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount once; value sync below
  }, []);

  useEffect(() => {
    const instance = editor.current;
    if (!instance) return;
    const current = instance.getValue();
    if (current === value) return;
    changing.current = true;
    instance.setValue(value);
    changing.current = false;
  }, [value]);

  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(theme));
  }, [theme]);

  useEffect(() => {
    editor.current?.updateOptions({ readOnly });
  }, [readOnly]);

  return <div className="nd-json-editor" ref={host} />;
}
