// Tab completion via daemon `Complete` RPC (FIM-style prefix/suffix).

import * as vscode from "vscode";

import type { DaemonManager } from "@laji/client-core/daemon/lifecycle";
import { workspaceRoot } from "./context";

const DEBOUNCE_MS = 280;
const MAX_PREFIX_CHARS = 2400;
const MAX_SUFFIX_CHARS = 900;
const MIN_TRIGGER_CHARS = 2;

export class TabCompletionProvider implements vscode.InlineCompletionItemProvider, vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly daemon: DaemonManager) {}

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }

  provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _ctx: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<vscode.InlineCompletionItem[]> {
    if (this.disposed || token.isCancellationRequested) return [];
    const root = workspaceRoot();
    if (!root) return [];

    const offset = document.offsetAt(position);
    const full = document.getText();
    const prefix = full.slice(Math.max(0, offset - MAX_PREFIX_CHARS), offset);
    const suffix = full.slice(offset, Math.min(full.length, offset + MAX_SUFFIX_CHARS));
    if (prefix.trim().length < MIN_TRIGGER_CHARS && suffix.trim().length < MIN_TRIGGER_CHARS) {
      return [];
    }

    return new Promise((resolve) => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        if (token.isCancellationRequested) {
          resolve([]);
          return;
        }
        try {
          const client = await this.daemon.ensureClient();
          const rel = vscode.workspace.asRelativePath(document.uri).replace(/\\/g, "/");
          const res = await client.complete({
            workspace_root: root,
            path: rel,
            line: position.line + 1,
            column: position.character + 1,
            prefix,
            suffix,
          });
          const text = sanitizeCompletion(res.text ?? "");
          if (!text) {
            resolve([]);
            return;
          }
          resolve([new vscode.InlineCompletionItem(text, new vscode.Range(position, position))]);
        } catch {
          resolve([]);
        }
      }, DEBOUNCE_MS);
    });
  }
}

/** Strip markdown fences and accidental leading/trailing whitespace from model output. */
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

export function registerTabCompletion(context: vscode.ExtensionContext, daemon: DaemonManager): void {
  const cfg = () => vscode.workspace.getConfiguration("nerve.agent").get<boolean>("tabCompletion", true);
  const provider = new TabCompletionProvider(daemon);
  const reg = vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, {
    provideInlineCompletionItems(doc, pos, ctx, token) {
      if (!cfg()) return [];
      return provider.provideInlineCompletionItems(doc, pos, ctx, token);
    },
  });
  context.subscriptions.push(provider, reg);
}
