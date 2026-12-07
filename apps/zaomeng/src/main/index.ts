// Standalone Zaomeng AI client entry point. First phase: single window + minimal
// typed IPC bridge. The daemon/session/settings integration arrives next.

import { app, BrowserWindow, ipcMain, nativeTheme } from "electron";
import * as path from "node:path";

import type {
  AppInfo,
  InvokeMethod,
  InvokeParams,
  InvokeResponse,
  InvokeResult,
} from "../shared/desktop-messages";
import { IPC_CHANNELS } from "../shared/desktop-messages";
import { createMainWindow, type Logger } from "./window";

const APP_ROOT = path.resolve(__dirname, "..", "..");
const DIST_DIR = path.join(APP_ROOT, "dist");
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL ?? null;

const log: Logger = {
  info: (msg) => console.info(`[zaomeng] ${msg}`),
  warn: (msg) => console.warn(`[zaomeng] ${msg}`),
  error: (msg) => console.error(`[zaomeng] ${msg}`),
};

let mainWindow: BrowserWindow | null = null;

function appInfo(): AppInfo {
  return {
    name: "Zaomeng AI",
    version: app.getVersion(),
    platform: process.platform,
  };
}

const HANDLERS: {
  [M in InvokeMethod]: (params: InvokeParams<M>) => InvokeResult<M>;
} = {
  "app:info": () => appInfo(),
};

function registerIpc(): void {
  ipcMain.handle(IPC_CHANNELS.invoke, (_event, raw: unknown) => {
    const req = raw as { method?: InvokeMethod; params?: unknown };
    const method = req?.method as InvokeMethod | undefined;
    if (!method || !(method in HANDLERS)) {
      const res: InvokeResponse<never> = { ok: false, error: `unknown method: ${String(method)}` };
      return Promise.resolve(res);
    }
    try {
      const result = HANDLERS[method]((req?.params ?? {}) as InvokeParams<typeof method>);
      const res: InvokeResponse<typeof result> = { ok: true, result };
      return Promise.resolve(res);
    } catch (e) {
      const res: InvokeResponse<never> = { ok: false, error: e instanceof Error ? e.message : String(e) };
      return Promise.resolve(res);
    }
  });
}

function createWindow(): void {
  const theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  mainWindow = createMainWindow({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    iconPath: null,
    theme,
    log,
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
