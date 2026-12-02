// Startup splash: block the main window until the engine is reachable.
// Used for packaged installs and Windows dev mirror (`build:win` / `dev-windows.ps1`).
// User-facing copy avoids "daemon"; failures offer retry or quit only.

import { BrowserWindow, ipcMain } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { Locale } from "../shared/settings";

/** Transparent frameless splash: window shape = rounded grid panel (no nested card / OS chrome). */
const SPLASH_LOADING = { width: 360, height: 220 };
const SPLASH_ERROR = { width: 360, height: 320 };

export interface SplashControllerOptions {
  distDir: string;
  iconPath: string | null;
  locale: Locale;
  log: Logger;
}

export interface SplashController {
  showLoading(): void;
  /** Stable engine error code (`classifyEngineError`); splash HTML maps it to copy (no Unicode in URL). */
  showError(code: string): Promise<"retry" | "quit">;
  close(): void;
}

export function createSplashController(opts: SplashControllerOptions): SplashController {
  let win: BrowserWindow | null = null;
  let errorResolve: ((action: "retry" | "quit") => void) | null = null;
  let ipcRegistered = false;

  const langParam = opts.locale === "zh-CN" ? "zh-CN" : "en";
  const windowTitle = "Laji Agent";
  const preloadPath = path.join(opts.distDir, "preload", "splash.cjs");
  const splashDir = path.join(opts.distDir, "splash");

  const ensureWindow = (size: { width: number; height: number }): BrowserWindow => {
    if (win && !win.isDestroyed()) {
      win.setSize(size.width, size.height, true);
      win.center();
      return win;
    }
    win = new BrowserWindow({
      width: size.width,
      height: size.height,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      show: false,
      frame: false,
      transparent: true,
      thickFrame: false,
      hasShadow: false,
      title: windowTitle,
      icon: opts.iconPath ?? undefined,
      backgroundColor: "#00000000",
      skipTaskbar: true,
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    win.setMenuBarVisibility(false);
    return win;
  };

  const loadSplashPage = async (
    page: "loading.html" | "error.html",
    query: Record<string, string>,
  ): Promise<void> => {
    const file = path.join(splashDir, page);
    if (!fs.existsSync(file)) {
      opts.log.error(`splash asset missing: ${file}`);
    }
    const size = page === "error.html" ? SPLASH_ERROR : SPLASH_LOADING;
    const w = ensureWindow(size);
    await w.loadFile(file, { query: { lang: langParam, ...query } });
    if (!w.isDestroyed() && !w.isVisible()) {
      w.show();
    }
  };

  if (!ipcRegistered) {
    ipcRegistered = true;
    ipcMain.handle("splash:retry", () => {
      errorResolve?.("retry");
      errorResolve = null;
    });
    ipcMain.handle("splash:quit", () => {
      errorResolve?.("quit");
      errorResolve = null;
    });
  }

  return {
    showLoading() {
      void loadSplashPage("loading.html", {});
    },

    showError(code: string) {
      const safe = code.replace(/[^a-z0-9_]/gi, "").slice(0, 48) || "not_ready";
      void loadSplashPage("error.html", { code: safe });
      opts.log.warn(`splash error code: ${safe}`);
      return new Promise<"retry" | "quit">((resolve) => {
        errorResolve = resolve;
      });
    },

    close() {
      errorResolve = null;
      if (win && !win.isDestroyed()) {
        win.close();
      }
      win = null;
    },
  };
}
