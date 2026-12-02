// Main window: renderer isolation (contextIsolation + sandbox, no Node), strict
// CSP injected on every response, navigation and window.open locked down, and
// window geometry remembered across launches (state.json `windowBounds`).

import { BrowserWindow, screen, session, shell } from "electron";
import * as path from "node:path";
import { platform } from "node:process";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { WindowBounds } from "../shared/state";
import { WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH, boundsOnScreen } from "../shared/state";
import { contentSecurityPolicy } from "./csp";

const DEFAULT_WIDTH = 1380;
const DEFAULT_HEIGHT = 880;
/** Geometry changes arrive per pixel while dragging; persist once the user stops. */
const BOUNDS_SAVE_DEBOUNCE_MS = 400;
/** Matches `.nd-sidebar-top` / `.nd-topbar` min-height so window controls align with the chrome row. */
export const TITLE_BAR_OVERLAY_HEIGHT = 40;

export function titleBarOverlayColors(theme: "light" | "dark"): { color: string; symbolColor: string } {
  return theme === "dark"
    ? { color: "#181818", symbolColor: "#cccccc" }
    : { color: "#ffffff", symbolColor: "#24292f" };
}

/** Sync overlay tint when the user switches light/dark (Windows/Linux only). */
export function applyTitleBarOverlay(win: BrowserWindow, theme: "light" | "dark"): void {
  if (platform !== "win32" && platform !== "linux") return;
  if (typeof win.setTitleBarOverlay !== "function") return;
  win.setTitleBarOverlay({ ...titleBarOverlayColors(theme), height: TITLE_BAR_OVERLAY_HEIGHT });
}

function frameOptions(theme: "light" | "dark"): Partial<Electron.BrowserWindowConstructorOptions> {
  if (platform === "darwin") {
    return { titleBarStyle: "hiddenInset" };
  }
  if (platform === "win32" || platform === "linux") {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: { ...titleBarOverlayColors(theme), height: TITLE_BAR_OVERLAY_HEIGHT },
    };
  }
  return {};
}

export interface WindowOptions {
  distDir: string;
  /** Vite dev server (development only); production loads `dist/renderer/index.html`. */
  devServerUrl: string | null;
  iconPath: string | null;
  /** Remembered geometry; ignored when it no longer intersects a connected display. */
  bounds: WindowBounds | null;
  /** Initial chrome theme for `titleBarOverlay` (Windows/Linux). */
  theme: "light" | "dark";
  onBounds: (bounds: WindowBounds) => void;
  log: Logger;
}

export function installContentSecurityPolicy(devServerUrl: string | null): void {
  const csp = contentSecurityPolicy(devServerUrl);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp] } });
  });
}

export function createMainWindow(opts: WindowOptions): BrowserWindow {
  const remembered = boundsOnScreen(opts.bounds, screen.getAllDisplays());
  const win = new BrowserWindow({
    width: remembered?.width ?? DEFAULT_WIDTH,
    height: remembered?.height ?? DEFAULT_HEIGHT,
    ...(remembered ? { x: remembered.x, y: remembered.y } : {}),
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    title: "",
    icon: opts.iconPath ?? undefined,
    backgroundColor: opts.theme === "dark" ? "#1b1b1b" : "#ffffff",
    autoHideMenuBar: true,
    ...frameOptions(opts.theme),
    webPreferences: {
      preload: path.join(opts.distDir, "preload", "index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (opts.devServerUrl) {
      const origin = new URL(opts.devServerUrl).origin;
      if (url.startsWith(origin)) return;
    } else if (url.startsWith("file://")) {
      return;
    }
    event.preventDefault();
    opts.log.warn(`blocked navigation to ${url}`);
  });
  win.once("ready-to-show", () => {
    if (remembered?.maximized) win.maximize();
    win.show();
  });

  // Persist geometry (normal bounds while maximised, so un-maximising restores the previous size).
  let timer: NodeJS.Timeout | null = null;
  const save = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    const maximized = win.isMaximized();
    const b = maximized ? win.getNormalBounds() : win.getBounds();
    opts.onBounds({ x: b.x, y: b.y, width: b.width, height: b.height, maximized });
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, BOUNDS_SAVE_DEBOUNCE_MS);
  };
  win.on("resize", schedule);
  win.on("move", schedule);
  win.on("maximize", schedule);
  win.on("unmaximize", schedule);
  win.on("close", () => {
    if (timer) clearTimeout(timer);
    save();
  });

  if (opts.devServerUrl) {
    void win.loadURL(opts.devServerUrl).catch((err: unknown) => {
      opts.log.error(`loadURL failed: ${describeLoadError(err)} (${opts.devServerUrl})`);
    });
  } else {
    void win.loadFile(path.join(opts.distDir, "renderer", "index.html")).catch((err: unknown) => {
      opts.log.error(`loadFile failed: ${describeLoadError(err)}`);
    });
  }
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    opts.log.error(`renderer did-fail-load ${code} ${desc} ${url}`);
  });
  if (opts.devServerUrl) {
    win.webContents.on("console-message", (event) => {
      opts.log.info(`[renderer] ${event.message} (${event.sourceId}:${event.line})`);
    });
    win.webContents.once("did-finish-load", () => {
      if (process.env.NERVE_DEV_DEVTOOLS === "1") {
        win.webContents.openDevTools({ mode: "detach" });
      }
    });
  }

  let rendererReloadAttempts = 0;
  const reloadRenderer = (reason: string): void => {
    if (win.isDestroyed()) return;
    if (rendererReloadAttempts >= 3) {
      opts.log.error(`renderer reload cap reached after ${reason}`);
      return;
    }
    rendererReloadAttempts += 1;
    opts.log.warn(`reloading renderer (${reason}), attempt ${rendererReloadAttempts}`);
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.reload();
    }, 500 * rendererReloadAttempts);
  };

  win.webContents.on("render-process-gone", (_event, details) => {
    opts.log.error(`renderer process gone: ${details.reason} code=${details.exitCode}`);
    reloadRenderer(`render-process-gone:${details.reason}`);
  });
  win.on("unresponsive", () => {
    opts.log.error("renderer window unresponsive");
  });
  win.webContents.on("child-process-gone", (_event, details) => {
    if (details.type === "GPU") return;
    opts.log.error(`child process gone: ${details.type} ${details.reason}`);
  });

  win.webContents.on("did-finish-load", () => {
    rendererReloadAttempts = 0;
  });

  return win;
}

function describeLoadError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
