// Sidebar webview host. Renders the React bundle from `dist/webview.js` with a
// nonce-based CSP and bridges messages to `SessionController`.

import * as vscode from "vscode";

import { decodeWebviewMessage } from "../shared/messages";
import type { HostToWebview } from "../shared/messages";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { SessionController } from "./SessionController";

export const CHAT_VIEW_ID = "nerve.chat";

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: SessionController,
    private readonly log: Logger,
    /** 界面语言来源：Laji 设置里的 `locale`，不是 VS Code 的界面语言。 */
    private readonly locale: () => string,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    // VS Code re-resolves the view after it was closed; drop listeners of the previous instance.
    this.disposeViewListeners();
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    // 面板白屏时的分诊日志：这三行能定位「视图没解析 / webview 脚本没跑 / 跑了但没收发消息」。
    // 抛错的 webview 在 Extension Host 控制台里看不到，所以这里至少把宿主侧看到的事写全。
    this.log.info("chat view resolved; bundle=" + webviewBundleUri(this.extensionUri).toString());
    view.webview.html = this.html(view.webview);

    this.controller.attach((msg) => this.post(msg));
    this.disposables.push(
      view.webview.onDidReceiveMessage((raw: unknown) => {
        const msg = decodeWebviewMessage(raw);
        if (!msg) {
          this.log.warn(`dropping malformed webview message: ${safeJson(raw)}`);
          return;
        }
        this.log.info(`webview -> host: ${msg.type}`);
        void this.controller.handle(msg).catch((e: unknown) => {
          this.log.error(`handling ${msg.type} failed: ${e instanceof Error ? e.message : String(e)}`);
        });
      }),
      view.onDidDispose(() => {
        this.controller.detach();
        this.view = null;
        this.disposeViewListeners();
      }),
      view.onDidChangeVisibility(() => {
        this.log.info("chat view visible=" + String(view.visible));
        if (view.visible) this.syncLocale();
      }),
    );
  }

  private disposeViewListeners(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  get isVisible(): boolean {
    return this.view?.visible ?? false;
  }

  reveal(): void {
    this.view?.show(true);
  }

  post(msg: HostToWebview): void {
    this.log.info(`host -> webview: ${msg.type}` + (this.view ? "" : " (视图不在，消息丢弃)"));
    void this.view?.webview.postMessage(msg);
  }

  /**
   * 把当前语言推给已挂载的面板。设置页改语言时由 extension.ts 调；切回面板时也调一次，
   * 避免面板挂载期间语言被改过却停在旧文案。
   */
  syncLocale(): void {
    this.post({ type: "locale", locale: this.locale() });
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css"));
    const nonce = makeNonce();
    // The webview reads `<html lang>` to pick its message catalogue (zh-CN / en): the host writes
    // the Laji setting here, so the panel does not fall back to VS Code's own UI language.
    const lang = escapeAttribute(this.locale());
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} https: data: blob:`,
      `media-src ${webview.cspSource} https: data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `frame-src ${webview.cspSource} https:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="${lang}" data-ui-style="laji" data-laji-host="vscode">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body { display: flex; flex-direction: column; }
#root { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
</style>
<link rel="stylesheet" href="${style.toString()}" />
<title>Laji Workspace</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.disposeViewListeners();
  }
}

/** Locale tags are `[a-zA-Z-]`; anything else is dropped so the attribute cannot break out of the markup. */
function escapeAttribute(v: string): string {
  return v.replace(/[^a-zA-Z0-9-]/g, "");
}

/** 分诊日志用：面板实际加载的是哪个 bundle（Code 里可能同时存在多份扩展）。 */
function webviewBundleUri(extensionUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(extensionUri, "dist", "webview.js");
}

function makeNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v).slice(0, 200);
  } catch {
    return String(v);
  }
}
