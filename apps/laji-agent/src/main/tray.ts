// Tray icon and "minimise to tray" behaviour. Enabled by the `minimizeToTray`
// setting: while on, minimising or closing the window hides it to the tray and
// the app keeps running (the daemon it started keeps serving other clients);
// Quit from the tray menu or the File menu ends the process.

import { Menu, Tray, app, nativeImage } from "electron";
import type { BrowserWindow } from "electron";

/** Logical size for PNG fallback. Keep all Windows ICO sizes intact. */
const TRAY_ICON_PX = 16;

export interface TrayLabels {
  show: string;
  quit: string;
}

export interface TrayOptions {
  iconPath: string | null;
  window: () => BrowserWindow | null;
  /** Real quit (bypasses the hide-on-close interception). */
  quit: () => void;
  labels: () => TrayLabels;
  /** Surfaces a load failure instead of leaving an unexplained blank tray slot. */
  warn?: (message: string) => void;
}

export class TrayController {
  private tray: Tray | null = null;
  private hideOnClose = false;

  constructor(private readonly opts: TrayOptions) {}

  get enabled(): boolean {
    return this.tray !== null;
  }

  /** Apply the setting: create or destroy the tray icon. */
  setEnabled(on: boolean): void {
    this.hideOnClose = on;
    if (on && !this.tray) this.create();
    if (!on && this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  /** Labels follow the UI locale; rebuild the menu when it changes. */
  refreshMenu(): void {
    if (this.tray) this.tray.setContextMenu(this.buildMenu());
  }

  /**
   * Window `close` hook. Returns true when the event was consumed (window hidden)
   * so the caller `preventDefault()`s it.
   */
  interceptHide(win: BrowserWindow): boolean {
    if (!this.hideOnClose || !this.tray) return false;
    win.hide();
    return true;
  }

  showWindow(): void {
    const win = this.opts.window();
    if (!win) return;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  }

  dispose(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  private create(): void {
    const { iconPath } = this.opts;
    if (!iconPath) return;
    try {
      if (process.platform === "win32" && iconPath.endsWith(".ico")) {
        this.tray = new Tray(iconPath);
      } else {
        const image = nativeImage.createFromPath(iconPath);
        if (image.isEmpty()) {
          this.opts.warn?.(`tray icon not loaded: ${iconPath}`);
          return;
        }
        this.tray = new Tray(image.resize({ width: TRAY_ICON_PX, height: TRAY_ICON_PX }));
      }
    } catch (error) {
      this.opts.warn?.(`cannot create tray: ${error}`);
      return;
    }
    this.tray.setToolTip(`Laji ${app.getVersion()}`);
    this.tray.setContextMenu(this.buildMenu());
    // Left click toggles the window on Windows / Linux; macOS opens the menu on any click,
    // so the toggle must not be registered there — it would hide the focused window on the
    // menu click, and every later click only reopens the menu (window never comes back).
    if (process.platform !== "darwin") {
      this.tray.on("click", () => {
        const win = this.opts.window();
        if (win && win.isVisible() && !win.isMinimized() && win.isFocused()) win.hide();
        else this.showWindow();
      });
    }
  }

  private buildMenu(): Menu {
    const l = this.opts.labels();
    return Menu.buildFromTemplate([
      { label: l.show, click: () => this.showWindow() },
      { type: "separator" },
      { label: l.quit, click: () => this.opts.quit() },
    ]);
  }
}
