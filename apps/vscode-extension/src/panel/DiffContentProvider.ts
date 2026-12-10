// Virtual documents backing "Open diff in editor" for approval previews.
//
// Contents are held in memory keyed by an opaque id; `vscode.diff` is opened
// with two `nerve-diff:` URIs (before / after). Entries are released when the
// corresponding tab closes so long sessions do not accumulate previews.

import * as vscode from "vscode";

export const DIFF_SCHEME = "nerve-diff";

export class DiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly disposables: vscode.Disposable[] = [];
  private counter = 0;

  readonly onDidChange = this.emitter.event;

  constructor() {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, this),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme === DIFF_SCHEME) {
          this.contents.delete(doc.uri.path);
        }
      }),
    );
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? "";
  }

  /**
   * Register a before/after pair and return the two URIs. `displayPath` is used
   * as the file name segment so the editor picks the right language mode.
   */
  register(displayPath: string, before: string, after: string): { left: vscode.Uri; right: vscode.Uri } {
    const id = `${Date.now()}-${(this.counter += 1)}`;
    const safe = displayPath.replace(/^\/+/, "");
    const left = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${id}/before/${safe}` });
    const right = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${id}/after/${safe}` });
    this.contents.set(left.path, before);
    this.contents.set(right.path, after);
    return { left, right };
  }

  /** Single read-only document, e.g. the raw unified diff when sides cannot be reconstructed. */
  registerSingle(displayName: string, content: string): vscode.Uri {
    const id = `${Date.now()}-${(this.counter += 1)}`;
    const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${id}/${displayName}` });
    this.contents.set(uri.path, content);
    return uri;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
    this.contents.clear();
  }
}
