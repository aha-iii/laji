// Tray icon and "minimise to tray" behaviour. Enabled by the `minimizeToTray`
// setting: while on, minimising or closing the window hides it to the tray and
// the app keeps running (the daemon it started keeps serving other clients);
// Quit from the tray menu or the File menu ends the process.

import { Menu, Tray, app, nativeImage } from "electron";
import type { BrowserWindow } from "electron";

import type { DesktopCommand } from "../shared/desktop-messages";

/** Tray icons are rendered at 16 px logical on every desktop; the source PNG is 512 px. */
const TRAY_ICON_PX = 16;

export interface TrayLabels {
  show: string;
  newTask: string;
  usage: string;
  mcp: string;
  settings: string;
  quit: string;
}

export interface TrayOptions {
  iconPath: string;
  window: () => BrowserWindow | null;
  send: (command: DesktopCommand) => void;
  /** Real quit (bypasses the hide-on-close interception). */
  quit: () => void;
  labels: () => TrayLabels;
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
   * Window `close` / `minimize` hook. Returns true when the event was consumed
   * (window hidden) so the caller `preventDefault()`s it.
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
    const image = nativeImage.createFromPath(this.opts.iconPath);
    const icon = image.isEmpty() ? image : image.resize({ width: TRAY_ICON_PX, height: TRAY_ICON_PX });
    this.tray = new Tray(icon);
    this.tray.setToolTip(`Laji ${app.getVersion()}`);
    this.tray.setContextMenu(this.buildMenu());
    // Left click toggles the window on Windows / Linux; macOS opens the menu on any click.
    this.tray.on("click", () => {
      const win = this.opts.window();
      if (win && win.isVisible() && !win.isMinimized() && win.isFocused()) win.hide();
      else this.showWindow();
    });
  }

  private buildMenu(): Menu {
    const l = this.opts.labels();
    const open = (command: DesktopCommand) => () => {
      this.showWindow();
      this.opts.send(command);
    };
    return Menu.buildFromTemplate([
      { label: l.show, click: () => this.showWindow() },
      { type: "separator" },
      { label: l.newTask, click: open("newTask") },
      { label: l.usage, click: open("usage") },
      { label: l.mcp, click: open("mcp") },
      { label: l.settings, click: open("settings") },
      { type: "separator" },
      { label: l.quit, click: () => this.opts.quit() },
    ]);
  }
}
