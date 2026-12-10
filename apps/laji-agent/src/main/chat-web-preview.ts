import { session, WebContentsView, type BrowserWindow, type Session } from "electron";
import type { DesktopEvent, WebPreviewAction, WebPreviewBounds } from "../shared/desktop-messages";

interface OpenPreview {
  id: string;
  owner: BrowserWindow;
  view: WebContentsView;
  url: string;
  failed: boolean;
  detachListeners(): void;
}

function httpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // Invalid URL.
  }
  return null;
}

/** One browser surface over the chat window, with no preload or desktop bridge. */
export class ChatWebPreview {
  private active?: OpenPreview;
  private isolatedSession?: Session;

  constructor(private readonly send: (event: DesktopEvent) => void) {}

  open(owner: BrowserWindow, id: string, url: string, bounds: WebPreviewBounds): boolean {
    const href = httpUrl(url);
    if (!href) throw new Error("Expected an HTTP or HTTPS page");
    this.close();
    const view = new WebContentsView({
      webPreferences: {
        session: this.getSession(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        disableDialogs: true,
      },
    });
    const contents = view.webContents;
    const dispose = () => this.close(id);
    const onOwnerNavigation = (event: { isMainFrame: boolean; isSameDocument?: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) dispose();
    };
    const preview: OpenPreview = {
      id, owner, view, url: href, failed: false,
      detachListeners: () => {
        owner.off("closed", dispose);
        if (!owner.isDestroyed()) owner.webContents.off("did-start-navigation", onOwnerNavigation);
      },
    };
    this.active = preview;
    owner.once("closed", dispose);
    owner.webContents.on("did-start-navigation", onOwnerNavigation);
    owner.contentView.addChildView(view);
    this.resize(id, bounds);

    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame && !httpUrl(event.url)) event.preventDefault();
    });
    contents.on("will-redirect", (event) => {
      if (event.isMainFrame && !httpUrl(event.url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url: target }) => {
      const next = httpUrl(target);
      if (next && this.active === preview) this.load(preview, next);
      return { action: "deny" };
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        dispose();
      }
    });
    contents.on("did-start-navigation", (event) => {
      if (!event.isMainFrame) return;
      preview.url = httpUrl(event.url) ?? preview.url;
      preview.failed = false;
      this.update(preview);
    });
    const syncUrl = () => {
      if (!preview.failed) preview.url = httpUrl(contents.getURL()) ?? preview.url;
      this.update(preview);
    };
    contents.on("did-stop-loading", syncUrl);
    contents.on("did-navigate", syncUrl);
    contents.on("did-navigate-in-page", syncUrl);
    contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      preview.url = httpUrl(url) ?? preview.url;
      this.fail(preview);
    });
    contents.on("render-process-gone", () => this.fail(preview));
    this.load(preview, href);
    return true;
  }

  resize(id: string, bounds: WebPreviewBounds): boolean {
    const preview = this.active;
    if (!preview || preview.id !== id) return false;
    const { owner, view } = preview;
    const { width, height } = owner.getContentBounds();
    const zoom = owner.webContents.getZoomFactor();
    const clamp = (value: number, max: number) => Math.max(0, Math.min(Math.round(value * zoom), max));
    const x = clamp(bounds.x, width);
    const y = clamp(bounds.y, height);
    view.setBounds({
      x,
      y,
      width: Math.max(0, clamp(bounds.x + bounds.width, width) - x),
      height: Math.max(0, clamp(bounds.y + bounds.height, height) - y),
    });
    return true;
  }

  command(id: string, action: WebPreviewAction): boolean {
    const preview = this.active;
    if (!preview || preview.id !== id) return false;
    if (action === "close") {
      this.close(id);
      return true;
    }
    const contents = preview.view.webContents;
    const history = contents.navigationHistory;
    if (action === "back" && history.canGoBack()) history.goBack();
    if (action === "forward" && history.canGoForward()) history.goForward();
    if (action === "reload") {
      if (preview.failed) this.load(preview, preview.url);
      else contents.reload();
    }
    return true;
  }

  private getSession(): Session {
    if (!this.isolatedSession) {
      const isolated = session.fromPartition("laji-chat-web-preview");
      isolated.setPermissionCheckHandler(() => false);
      isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      isolated.on("will-download", (event) => event.preventDefault());
      this.isolatedSession = isolated;
    }
    return this.isolatedSession;
  }

  private load(preview: OpenPreview, url: string): void {
    preview.url = url;
    void preview.view.webContents.loadURL(url).catch(() => {
      // Main-frame load errors are reported by did-fail-load.
    });
  }

  private fail(preview: OpenPreview): void {
    preview.failed = true;
    this.update(preview);
  }

  private update(preview: OpenPreview): void {
    if (this.active !== preview || preview.owner.isDestroyed()) return;
    const contents = preview.view.webContents;
    preview.view.setVisible(!preview.failed);
    this.send({
      type: "webPreview", id: preview.id,
      state: {
        url: preview.url,
        loading: contents.isLoadingMainFrame(),
        failed: preview.failed,
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
      },
    });
  }

  private close(id?: string): void {
    const preview = this.active;
    if (!preview || (id !== undefined && preview.id !== id)) return;
    this.active = undefined;
    const { owner, view } = preview;
    preview.detachListeners();
    if (!owner.isDestroyed()) {
      owner.contentView.removeChildView(view);
      owner.webContents.focus();
      this.send({ type: "webPreview", id: preview.id, state: null });
    }
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
  }
}
