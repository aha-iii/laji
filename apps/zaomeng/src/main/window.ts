// Primary (and only) window for the standalone Zaomeng client. Same isolation
// as the Agent window: contextIsolation + sandbox, no Node in the renderer,
// navigation locked down.

import { BrowserWindow, shell } from "electron";
import * as path from "node:path";

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface WindowOptions {
  distDir: string;
  /** Vite dev server (development only); production loads `dist/renderer/index.html`. */
  devServerUrl: string | null;
  iconPath: string | null;
  theme: "light" | "dark";
  log: Logger;
}

const DEFAULT_WIDTH = 1600;
const DEFAULT_HEIGHT = 900;
const WINDOW_MIN_WIDTH = 1200;
const WINDOW_MIN_HEIGHT = 720;

export function createMainWindow(opts: WindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    title: "造梦 AI",
    icon: opts.iconPath ?? undefined,
    backgroundColor: opts.theme === "dark" ? "#09090e" : "#ffffff",
    autoHideMenuBar: true,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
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

  win.once("ready-to-show", () => win.show());

  const rendererUrl = opts.devServerUrl ? `${opts.devServerUrl.replace(/\/$/, "")}/index.html` : null;
  if (rendererUrl) {
    void win.loadURL(rendererUrl).catch((err: unknown) => {
      opts.log.error(`loadURL failed: ${err instanceof Error ? err.message : String(err)} (${rendererUrl})`);
    });
  } else {
    // 生产态挂完整暗色玻璃创作台原型（public/prototype/index.html，本地图片随包拷贝）。
    const prototypeFile = path.join(opts.distDir, "renderer", "prototype", "index.html");
    void win.loadFile(prototypeFile).catch((err: unknown) => {
      opts.log.error(`loadFile failed: ${err instanceof Error ? err.message : String(err)} (${prototypeFile})`);
    });
  }
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    opts.log.error(`zaomeng did-fail-load ${code} ${desc} ${url}`);
  });

  return win;
}
