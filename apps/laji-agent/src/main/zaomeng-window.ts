// Standalone Zaomeng AI client window. One BrowserWindow for the whole app —
// opening the tile again focuses the existing window instead of stacking copies.
// Same renderer isolation as the Agent window; loads `zaomeng.html`.

import type { BrowserWindow } from "electron";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { createZaomengWindow } from "./window";

export interface ZaomengWindowDeps {
  distDir: string;
  devServerUrl: string | null;
  iconPath: string | null;
  theme: () => "light" | "dark";
  agentWindow: () => BrowserWindow | null;
  log: Logger;
}

export interface ZaomengWindowController {
  /** Focus the existing window, or open a new one. Never rejects. */
  open(): void;
  /** True when `sender` belongs to the open Zaomeng window (IPC trust check). */
  isTrusted(sender: BrowserWindow["webContents"]): boolean;
  /** Close the window if open (app quit). */
  dispose(): void;
}

export function createZaomengController(deps: ZaomengWindowDeps): ZaomengWindowController {
  let win: BrowserWindow | null = null;

  const open = (): void => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return;
    }
    win = createZaomengWindow({
      distDir: deps.distDir,
      devServerUrl: deps.devServerUrl,
      iconPath: deps.iconPath,
      theme: deps.theme(),
      anchor: deps.agentWindow(),
      log: deps.log,
    });
    win.on("closed", () => {
      win = null;
    });
  };

  const isTrusted = (sender: BrowserWindow["webContents"]): boolean =>
    win !== null && !win.isDestroyed() && sender.id === win.webContents.id;

  const dispose = (): void => {
    if (win && !win.isDestroyed()) win.close();
    win = null;
  };

  return { open, isTrusted, dispose };
}
