// Monaco ghost-text completions via main-process `complete:request` → daemon Complete RPC.

import type { EditorContext } from "@laji/client-core/shared/model";

import type { WorkbenchHost } from "../host";
import { languageForPath, monaco } from "./setup";

const DEBOUNCE_MS = 280;
const MAX_PREFIX_CHARS = 2400;
const MAX_SUFFIX_CHARS = 900;
const MIN_TRIGGER_CHARS = 2;

function sanitizeCompletion(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    const end = text.indexOf("\n");
    text = end >= 0 ? text.slice(end + 1) : "";
    if (text.endsWith("```")) text = text.slice(0, -3);
    text = text.trim();
  }
  return text;
}

/** Register inline completions on a standalone editor; dispose on unmount. */
export function attachTabCompletion(
  editor: monaco.editor.IStandaloneCodeEditor,
  path: string,
  enabled: boolean,
  invoke: WorkbenchHost["invoke"],
): monaco.IDisposable {
  if (!enabled) return { dispose() {} };

  let cancelPending: (() => void) | undefined;

  const provider: monaco.languages.InlineCompletionsProvider = {
    provideInlineCompletions: (model, position, _ctx, token) =>
      new Promise((resolve) => {
        if (token.isCancellationRequested || model !== editor.getModel()) {
          resolve({ items: [] });
          return;
        }
        const offset = model.getOffsetAt(position);
        const full = model.getValue();
        const prefix = full.slice(Math.max(0, offset - MAX_PREFIX_CHARS), offset);
        const suffix = full.slice(offset, Math.min(full.length, offset + MAX_SUFFIX_CHARS));
        if (prefix.trim().length < MIN_TRIGGER_CHARS && suffix.trim().length < MIN_TRIGGER_CHARS) {
          resolve({ items: [] });
          return;
        }
        cancelPending?.();
        let cancelled = false;
        const timer = setTimeout(async () => {
          if (token.isCancellationRequested) {
            resolve({ items: [] });
            return;
          }
          try {
            const res = await invoke("complete:request", {
              path,
              line: position.lineNumber,
              column: position.column,
              prefix,
              suffix,
            });
            if (cancelled || token.isCancellationRequested || model !== editor.getModel()) {
              resolve({ items: [] });
              return;
            }
            const text = res && typeof res === "object" && "text" in res && typeof res.text === "string"
              ? sanitizeCompletion(res.text)
              : "";
            if (!text) {
              resolve({ items: [] });
              return;
            }
            const range = new monaco.Range(
              position.lineNumber,
              position.column,
              position.lineNumber,
              position.column,
            );
            resolve({
              items: [{ insertText: text, range }],
            });
          } catch {
            resolve({ items: [] });
          }
        }, DEBOUNCE_MS);
        cancelPending = () => {
          cancelled = true;
          clearTimeout(timer);
          resolve({ items: [] });
        };
      }),
    disposeInlineCompletions() {},
  };

  const lang = languageForPath(path);
  const registration = monaco.languages.registerInlineCompletionsProvider(lang, provider);
  return {
    dispose() {
      cancelPending?.();
      registration.dispose();
    },
  };
}

export function editorContextFromMonaco(path: string, editor: monaco.editor.IStandaloneCodeEditor): EditorContext {
  const model = editor.getModel();
  const sel = editor.getSelection();
  const languageId = model?.getLanguageId() ?? languageForPath(path);
  if (!model || !sel || sel.isEmpty()) {
    return { path, languageId, selection: null };
  }
  const text = model.getValueInRange(sel);
  if (text.trim() === "") {
    return { path, languageId, selection: null };
  }
  return {
    path,
    languageId,
    selection: {
      startLine: sel.startLineNumber,
      endLine: sel.endLineNumber,
      text,
    },
  };
}
