// Monaco ghost-text completions via main-process `complete:request` → daemon Complete RPC.

import type { EditorContext } from "@laji/client-core/shared/model";

import { languageForPath, monaco } from "./setup";

export type TabCompletionInvoke = (
  method: string,
  params: Record<string, unknown>,
) => Promise<{ text?: string }>;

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
  invoke: TabCompletionInvoke,
): monaco.IDisposable {
  if (!enabled) return { dispose() {} };

  let timer: ReturnType<typeof setTimeout> | undefined;

  const provider: monaco.languages.InlineCompletionsProvider = {
    provideInlineCompletions: (model, position, _ctx, token) =>
      new Promise((resolve) => {
        if (token.isCancellationRequested) {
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
        if (timer) clearTimeout(timer);
        timer = setTimeout(async () => {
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
            const text = sanitizeCompletion(res.text ?? "");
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
      }),
    freeInlineCompletions: () => {
      if (timer) clearTimeout(timer);
    },
  };

  const lang = languageForPath(path);
  return monaco.languages.registerInlineCompletionsProvider(lang, provider);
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
