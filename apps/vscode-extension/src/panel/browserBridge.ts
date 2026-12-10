// In-IDE browser session for agent tools (iframe webview + scripted snapshot/click/type).

import * as vscode from "vscode";

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
}

export class BrowserBridge implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private currentUrl = "";

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
    this.currentUrl = "";
  }

  async navigate(url: string): Promise<BrowserSnapshot> {
    const u = url.trim();
    if (!u.startsWith("http://") && !u.startsWith("https://")) {
      throw new Error("browser_navigate requires http(s) URL");
    }
    this.currentUrl = u;
    const panel = this.ensurePanel();
    panel.webview.html = this.wrapIframe(u);
    await this.waitForReady(panel, 12_000);
    return this.snapshotInternal(panel);
  }

  async snapshot(): Promise<BrowserSnapshot> {
    const panel = this.panel;
    if (!panel || !this.currentUrl) {
      throw new Error("no active browser session; call browser_navigate first");
    }
    return this.snapshotInternal(panel);
  }

  async click(selector: string): Promise<string> {
    const panel = this.requirePanel();
    const sel = selector.trim();
    if (!sel) throw new Error("selector required");
    const ok = await this.eval<boolean>(
      panel,
      `(function(){
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return false;
        el.click();
        return true;
      })()`,
    );
    if (!ok) throw new Error(`element not found: ${sel}`);
    return `clicked ${sel}`;
  }

  async type(selector: string, text: string): Promise<string> {
    const panel = this.requirePanel();
    const sel = selector.trim();
    if (!sel) throw new Error("selector required");
    const ok = await this.eval<boolean>(
      panel,
      `(function(){
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return false;
        el.focus();
        if ('value' in el) el.value = ${JSON.stringify(text)};
        else el.textContent = ${JSON.stringify(text)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    );
    if (!ok) throw new Error(`element not found: ${sel}`);
    return `typed into ${sel}`;
  }

  private requirePanel(): vscode.WebviewPanel {
    const panel = this.panel;
    if (!panel || !this.currentUrl) {
      throw new Error("no active browser session; call browser_navigate first");
    }
    return panel;
  }

  private ensurePanel(): vscode.WebviewPanel {
    if (this.panel) return this.panel;
    this.panel = vscode.window.createWebviewPanel(
      "lajiBrowser",
      "Laji Browser",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.panel.onDidDispose(() => {
      this.panel = null;
      this.currentUrl = "";
    });
    return this.panel;
  }

  private wrapIframe(url: string): string {
    const safe = url.replace(/"/g, "&quot;");
    return `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; frame-src *; img-src * data: blob:;">
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100vh;border:0;}</style>
</head>
<body>
<iframe id="frame" src="${safe}" sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals"></iframe>
<script>
  const vscode = acquireVsCodeApi();
  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'eval') {
      try {
        const frame = document.getElementById('frame');
        const win = frame && frame.contentWindow;
        if (!win) { vscode.postMessage({ type: 'evalResult', id: e.data.id, error: 'no frame' }); return; }
        const fn = new win.Function('return (' + e.data.expr + ')');
        const result = fn.call(win);
        vscode.postMessage({ type: 'evalResult', id: e.data.id, result });
      } catch (err) {
        vscode.postMessage({ type: 'evalResult', id: e.data.id, error: String(err) });
      }
    }
    if (e.data && e.data.type === 'snapshot') {
      try {
        const frame = document.getElementById('frame');
        const doc = frame && frame.contentDocument;
        if (!doc) { vscode.postMessage({ type: 'snapshotResult', id: e.data.id, error: 'no document' }); return; }
        vscode.postMessage({
          type: 'snapshotResult',
          id: e.data.id,
          result: {
            url: ${JSON.stringify(this.currentUrl)},
            title: doc.title || '',
            text: (doc.body && doc.body.innerText) ? doc.body.innerText.slice(0, 120000) : ''
          }
        });
      } catch (err) {
        vscode.postMessage({ type: 'snapshotResult', id: e.data.id, error: String(err) });
      }
    }
  });
  vscode.postMessage({ type: 'browserReady' });
</script>
</body></html>`;
  }

  private waitForReady(panel: vscode.WebviewPanel, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error("browser webview ready timeout"));
      }, timeoutMs);
      const sub = panel.webview.onDidReceiveMessage((msg) => {
        if (msg?.type === "browserReady") {
          clearTimeout(timer);
          sub.dispose();
          resolve();
        }
      });
    });
  }

  private snapshotInternal(panel: vscode.WebviewPanel): Promise<BrowserSnapshot> {
    return this.request<BrowserSnapshot>(panel, "snapshot");
  }

  private eval<T>(panel: vscode.WebviewPanel, expr: string): Promise<T> {
    return this.request<T>(panel, "eval", expr);
  }

  private request<T>(
    panel: vscode.WebviewPanel,
    kind: "snapshot" | "eval",
    expr?: string,
  ): Promise<T> {
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error(`browser ${kind} timeout`));
      }, 15_000);
      const sub = panel.webview.onDidReceiveMessage((msg) => {
        if (!msg || msg.id !== id) return;
        clearTimeout(timer);
        sub.dispose();
        const resultType = kind === "snapshot" ? "snapshotResult" : "evalResult";
        if (msg.type !== resultType) return;
        if (msg.error) reject(new Error(String(msg.error)));
        else resolve(msg.result as T);
      });
      if (kind === "snapshot") {
        void panel.webview.postMessage({ type: "snapshot", id });
      } else {
        void panel.webview.postMessage({ type: "eval", id, expr });
      }
    });
  }
}
