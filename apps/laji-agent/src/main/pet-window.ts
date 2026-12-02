// 桌面宠物层：一块铺满主屏工作区的透明置顶窗，宠物在里面用与主窗相同的
// `PetLayer` 渲染 —— 漫游、拖拽、气泡、提醒全部复用，不另写一套。
//
// 鼠标穿透：这块窗覆盖整个屏幕，绝不能吞掉本该给别的应用的点击。默认
// `setIgnoreMouseEvents(true, { forward: true })`：窗口不接收点击，但 mousemove
// 仍会转发到渲染进程；渲染侧做 DOM 命中检测，只在指针真的压在宠物/气泡上时
// 才请求真实命中区（`pet:set-interactive`），移开立刻恢复穿透。

import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from "electron";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

export interface PetWindowOptions {
  distDir: string;
  iconPath: string | null;
  /** 非空时页面走 vite dev server（与主窗同源），否则用 dist 里的产物。 */
  devServerUrl?: string | null;
  log: Logger;
}

export interface PetWindowController {
  /** 打开/关闭桌宠层（跟随设置，幂等）。关闭只是隐藏，保留窗口供下次复用。 */
  setEnabled(on: boolean): void;
  isEnabled(): boolean;
  dispose(): void;
}

const PET_IPC_INTERACTIVE = "pet:set-interactive";
const PET_IPC_CURSOR = "pet:cursor";
/* OS 级 mousemove 转发在这台环境实测不到渲染进程，命中检测改由主进程推光标：
   60ms 一次、位置变了才发，渲染侧拿到屏幕坐标自己做 DOM 命中。 */
const CURSOR_POLL_MS = 60;

export function createPetWindowController(opts: PetWindowOptions): PetWindowController {
  let win: BrowserWindow | null = null;
  let enabled = false;
  let interactive = false;
  let cursorTimer: NodeJS.Timeout | null = null;
  let lastCursor = { x: -1, y: -1 };

  const pushCursor = (): void => {
    const w = win;
    if (!w || w.isDestroyed() || !w.isVisible()) return;
    const point = screen.getCursorScreenPoint();
    if (point.x === lastCursor.x && point.y === lastCursor.y) return;
    lastCursor = { x: point.x, y: point.y };
    w.webContents.send(PET_IPC_CURSOR, point);
  };

  const startCursor = (): void => {
    if (cursorTimer) return;
    lastCursor = { x: -1, y: -1 };
    cursorTimer = setInterval(pushCursor, CURSOR_POLL_MS);
  };

  const stopCursor = (): void => {
    if (!cursorTimer) return;
    clearInterval(cursorTimer);
    cursorTimer = null;
  };

  const workArea = () => screen.getPrimaryDisplay().workArea;

  const applyBounds = (w: BrowserWindow): void => {
    if (w.isDestroyed()) return;
    const wa = workArea();
    w.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  };

  const applyInteraction = (w: BrowserWindow): void => {
    if (w.isDestroyed()) return;
    w.setIgnoreMouseEvents(!interactive, { forward: true });
  };

  // dev 态的 renderer 由 vite dev server 提供，dist 里的 pet.html 未必是最新产物，
  // 所以这里跟 `window.ts` 走同一套“dev-or-packaged”选择：能连上就用 dev，连不上回落产物。
  const loadPetPage = (w: BrowserWindow): void => {
    const devUrl = opts.devServerUrl?.replace(/\/$/, "");
    const file = path.join(opts.distDir, "renderer", "pet.html");
    if (!devUrl) {
      void w.loadFile(file).catch((err: unknown) => {
        opts.log.error(`pet window load failed: ${String(err)}`);
      });
      return;
    }
    void w.loadURL(`${devUrl}/pet.html`).catch((err: unknown) => {
      opts.log.warn(`pet dev renderer unreachable, using packaged build: ${String(err)}`);
      void w.loadFile(file).catch((fileErr: unknown) => {
        opts.log.error(`pet window load failed: ${String(fileErr)}`);
      });
    });
  };

  const ensureWindow = (): BrowserWindow => {
    if (win && !win.isDestroyed()) return win;
    const wa = workArea();
    const created = new BrowserWindow({
      x: wa.x,
      y: wa.y,
      width: wa.width,
      height: wa.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      thickFrame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      // 宠物不该抢走正在输入的焦点；`showInactive` + 该标志保证点宠物不激活窗口。
      focusable: false,
      autoHideMenuBar: true,
      title: "Laji Pet",
      icon: opts.iconPath ?? undefined,
      webPreferences: {
        preload: path.join(opts.distDir, "preload", "pet.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // 宠物要持续动：窗口失焦/被遮挡时也不能让 Chromium 降频。
        backgroundThrottling: false,
      },
    });
    win = created;
    interactive = false;
    created.setMenuBarVisibility(false);
    created.setAlwaysOnTop(true, "screen-saver");
    created.setIgnoreMouseEvents(true, { forward: true });
    created.once("ready-to-show", () => {
      if (win === created && !created.isDestroyed() && enabled) created.showInactive();
    });
    created.on("closed", () => {
      if (win === created) win = null;
      interactive = false;
      stopCursor();
    });
    loadPetPage(created);
    return created;
  };

  const onInteractive = (event: IpcMainInvokeEvent, next: unknown): { ok: boolean } => {
    const w = win;
    if (!w || w.isDestroyed()) return { ok: false };
    // 只认宠物窗自己发来的请求，主窗误调不会把桌面点击交出去。
    if (event.sender !== w.webContents) return { ok: false };
    const on = next === true;
    if (on === interactive) return { ok: true };
    interactive = on;
    applyInteraction(w);
    return { ok: true };
  };
  ipcMain.removeHandler(PET_IPC_INTERACTIVE);
  ipcMain.handle(PET_IPC_INTERACTIVE, onInteractive);

  const onMetricsChanged = (): void => {
    if (win && !win.isDestroyed()) applyBounds(win);
  };
  screen.on("display-metrics-changed", onMetricsChanged);
  screen.on("display-added", onMetricsChanged);
  screen.on("display-removed", onMetricsChanged);

  return {
    setEnabled(on: boolean) {
      enabled = on;
      if (!on) {
        stopCursor();
        if (win && !win.isDestroyed()) win.hide();
        return;
      }
      const w = ensureWindow();
      applyBounds(w);
      w.showInactive();
      startCursor();
    },

    isEnabled: () => enabled,

    dispose() {
      stopCursor();
      screen.removeListener("display-metrics-changed", onMetricsChanged);
      screen.removeListener("display-added", onMetricsChanged);
      screen.removeListener("display-removed", onMetricsChanged);
      ipcMain.removeHandler(PET_IPC_INTERACTIVE);
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
      enabled = false;
      interactive = false;
    },
  };
}
