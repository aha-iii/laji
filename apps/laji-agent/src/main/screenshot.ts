// Global shortcut screenshot. Captures one display, then a frameless overlay: drag a region
// (or click a window to snap), annotate, then copy or save.
// Window rects are collected before the overlay exists so WindowFromPoint is not the overlay itself.

import {
  BrowserWindow,
  ClipboardItem,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
} from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopEvent } from "../shared/desktop-messages";
import type { SnipSession, SnipWindow } from "../shared/snip";
import { clipToDisplay, physicalToDipBox, type Box } from "../shared/snip-geometry";
import { listTopLevelWindows } from "./win32-windows";
import { captureScrolling, isScrollRegion, type ScrollTargetWindow } from "./scroll-capture";

/** System-wide. Menu accelerators are not registered for this chord (they would fire twice). */
export const SNIP_ACCELERATOR = "CommandOrControl+Alt+S";

const PNG_PREFIX = "data:image/png;base64,";
const MAX_PNG_CHARS = 22_000_000;

export interface SnipControllerOptions {
  distDir: string;
  locale: () => string | undefined;
  mainWindow: () => BrowserWindow | null;
  pushDesktop: (ev: DesktopEvent) => void;
  log: Logger;
}

export interface SnipController {
  open(): Promise<void>;
  install(): void;
  dispose(): void;
}

const SWP_SHOWWINDOW = 0x0040;
const HWND_TOPMOST = -1n;
const WDA_NONE = 0;
const WDA_EXCLUDEFROMCAPTURE = 0x00000011;

interface KoffiFunc {
  (...args: unknown[]): unknown;
}

interface User32Lib {
  func(signature: string): KoffiFunc;
}

/** user32 loaded once per process: koffi keeps a single global registry of named types. */
let user32: User32Lib | null = null;

function loadUser32(log: Logger): User32Lib | null {
  if (user32) return user32;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require("koffi") as { load(path: string): User32Lib };
    user32 = koffi.load("user32.dll");
  } catch (err) {
    log.warn(`snip win32 setup failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  return user32;
}

/**
 * Keep the overlay out of its own frames: it stays on screen during a scrolling capture, so the
 * frames must show the window underneath instead of the overlay. Best effort — an older Windows
 * build simply ignores it and the caller falls back to a visible border in the frames.
 */
function setCaptureExcluded(overlay: BrowserWindow, excluded: boolean, log: Logger): void {
  if (process.platform !== "win32" || overlay.isDestroyed()) return;
  const lib = loadUser32(log);
  if (!lib) return;
  try {
    const setAffinity = lib.func("bool __stdcall SetWindowDisplayAffinity(intptr hWnd, uint dwAffinity)") as (
      hwnd: bigint,
      affinity: number,
    ) => boolean;
    const hwnd = overlay.getNativeWindowHandle().readBigInt64LE(0);
    const ok = setAffinity(hwnd, excluded ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE);
    if (!ok) log.warn(`snip overlay capture exclusion could not be set (excluded=${excluded})`);
  } catch (err) {
    log.warn(`snip overlay capture exclusion failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Cover the whole monitor, including the taskbar. DIP bounds alone are clamped to the work area on Windows. */
function coverFullDisplay(overlay: BrowserWindow, bounds: Electron.Rectangle, log: Logger): void {
  if (overlay.isDestroyed()) return;
  overlay.setAlwaysOnTop(true, "screen-saver");
  if (process.platform !== "win32") {
    overlay.setBounds(bounds);
    return;
  }
  overlay.setFullScreenable(true);
  if (!overlay.isFullScreen()) overlay.setFullScreen(true);
  // setBounds after fullscreen drops the window back above the taskbar.
  const lib = loadUser32(log);
  if (!lib) return;
  try {
    const setWindowPos = lib.func(
      "bool __stdcall SetWindowPos(intptr hWnd, intptr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags)",
    ) as (
      hwnd: bigint,
      insertAfter: bigint,
      x: number,
      y: number,
      cx: number,
      cy: number,
      flags: number,
    ) => boolean;
    const physical = screen.dipToScreenRect(overlay, bounds);
    const hwnd = overlay.getNativeWindowHandle().readBigInt64LE(0);
    setWindowPos(hwnd, HWND_TOPMOST, physical.x, physical.y, physical.width, physical.height, SWP_SHOWWINDOW);
  } catch (err) {
    log.warn(`snip cover display failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function createSnipController(opts: SnipControllerOptions): SnipController {
  let win: BrowserWindow | null = null;
  let opening: Promise<void> | null = null;
  let ipcReady = false;
  /** Set while a scrolling capture runs, and by the overlay's stop button. */
  let scrollStop = false;
  /** Re-raises the window the capture is scrolling, so it keeps the wheel. */
  let scrollRaise: (() => void) | null = null;
  /** Last stitched scrolling image, kept until the user finishes or cancels. */
  let scrollPng: Buffer | null = null;

  const copyFor = (zh: string, en: string): string => (opts.locale() === "en" ? en : zh);

  const close = (): void => {
    if (win && !win.isDestroyed()) win.close();
    win = null;
  };

  const focusMain = (): void => {
    const main = opts.mainWindow();
    if (!main || main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
  };

  const notice = (level: "info" | "error", message: string): void => {
    opts.pushDesktop({ type: "notice", level, message });
  };

  const decodePng = (dataBase64: string): Buffer | null => {
    if (typeof dataBase64 !== "string" || dataBase64.length === 0 || dataBase64.length > MAX_PNG_CHARS) {
      return null;
    }
    const raw = dataBase64.startsWith(PNG_PREFIX) ? dataBase64.slice(PNG_PREFIX.length) : dataBase64;
    const buf = Buffer.from(raw, "base64");
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
    return buf;
  };

  const writePng = (buf: Buffer): Promise<void> =>
    clipboard.write([new ClipboardItem({ "image/png": new Blob([Uint8Array.from(buf)], { type: "image/png" }) })]);

  const fromOverlay = (senderId: number): boolean =>
    win != null && !win.isDestroyed() && win.webContents.id === senderId;

  const ensureIpc = (): void => {
    if (ipcReady) return;
    ipcReady = true;
    ipcMain.handle("laji-snip:scroll", async (event, box: unknown) => {
      if (!fromOverlay(event.sender.id) || !isScrollRegion(box) || !pendingBounds) return { ok: false, reason: "" };
      const overlayWindow = win;
      if (!overlayWindow || overlayWindow.isDestroyed()) return { ok: false, reason: "" };
      const bounds = pendingBounds;
      // The overlay stays on screen for the whole capture (WeChat-style: the frame and the live
      // content stay visible), so it must not take the mouse/keyboard while the wheel is injected.
      const endScroll = (): void => {
        scrollStop = false;
        scrollRaise = null;
        if (!overlayWindow.isDestroyed()) {
          overlayWindow.setIgnoreMouseEvents(false);
          overlayWindow.focus();
        }
      };
      try {
        const display = screen.getDisplayMatching(bounds);
        scrollPng = null;
        scrollStop = false;
        // Let the user's wheel through to the window underneath; the overlay still draws.
        overlayWindow.setIgnoreMouseEvents(true, { forward: true });
        const outcome = await captureScrolling({
          display,
          region: box,
          log: opts.log,
          shouldStop: () => scrollStop,
          // The overlay covers the region, so the wheel target has to be resolved past it.
          skipWindows: [Number(overlayWindow.getNativeWindowHandle().readBigInt64LE(0))],
          // The user scrolls with their own wheel (WeChat-style); the capture only watches.
          manual: true,
          candidates: pendingTargets,
          onTarget: (raise) => {
            scrollRaise = raise;
          },
        });
        endScroll();
        if (!outcome.png) return { ok: false, reason: outcome.reason };
        scrollPng = outcome.png;
        const size = nativeImage.createFromBuffer(outcome.png).getSize();
        return { ok: true, reason: "", width: size.width, height: size.height };
      } catch (err) {
        endScroll();
        opts.log.warn(`snip scroll failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, reason: "" };
      }
    });
    ipcMain.handle("laji-snip:scroll-stop", (event) => {
      if (!fromOverlay(event.sender.id)) return false;
      scrollStop = true;
      return true;
    });
    // The overlay ignores mouse events while a capture runs; hovering the panel turns that off so
    // the buttons stay clickable. Moving back over the region hands the wheel to the target again.
    ipcMain.handle("laji-snip:mouse-pass", (event, pass: unknown) => {
      if (!fromOverlay(event.sender.id) || !win || win.isDestroyed()) return false;
      win.setIgnoreMouseEvents(pass === true, { forward: true });
      if (pass === true) scrollRaise?.();
      return true;
    });
    ipcMain.handle("laji-snip:scroll-finish", async (event) => {
      if (!fromOverlay(event.sender.id)) return false;
      const png = scrollPng;
      scrollPng = null;
      if (!png) return false;
      try {
        await writePng(png);
      } catch (err) {
        opts.log.warn(`snip scroll copy failed: ${err instanceof Error ? err.message : String(err)}`);
        notice("error", copyFor("复制到剪贴板失败。", "Couldn't copy to the clipboard."));
        return false;
      }
      close();
      focusMain();
      notice("info", copyFor("长截图已复制到剪贴板。", "Scrolling screenshot copied to the clipboard."));
      return true;
    });
    // The stitched image is still in memory, so saving it needs no round trip through the overlay.
    ipcMain.handle("laji-snip:scroll-download", async (event) => {
      const png = scrollPng;
      if (!fromOverlay(event.sender.id) || !win || !png) return false;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const picked = await dialog.showSaveDialog(win, {
        defaultPath: `laji-scroll-${stamp}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (picked.canceled || !picked.filePath) return false;
      try {
        await fs.promises.writeFile(picked.filePath, png);
      } catch (err) {
        opts.log.warn(`snip scroll save failed: ${err instanceof Error ? err.message : String(err)}`);
        notice("error", copyFor("长截图保存失败。", "Couldn't save the scrolling screenshot."));
        return false;
      }
      return true;
    });
    // The overlay draws the live desktop, so an export needs fresh pixels of the region; the overlay
    // itself is excluded from captures, so what comes back is the app underneath it.
    ipcMain.handle("laji-snip:refresh", async (event) => {
      if (!fromOverlay(event.sender.id) || !pendingBounds) return null;
      try {
        const display = screen.getDisplayMatching(pendingBounds);
        const sources = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: {
            width: Math.max(1, Math.round(display.size.width * display.scaleFactor)),
            height: Math.max(1, Math.round(display.size.height * display.scaleFactor)),
          },
        });
        const source = sources.find((s) => String(s.display_id) === String(display.id)) ?? sources[0];
        if (!source || source.thumbnail.isEmpty()) return null;
        return source.thumbnail.toDataURL();
      } catch (err) {
        opts.log.warn(`snip refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    });
    ipcMain.handle("laji-snip:copy", async (event, dataBase64: unknown) => {
      if (!fromOverlay(event.sender.id) || typeof dataBase64 !== "string") return false;
      const buf = decodePng(dataBase64);
      if (!buf) return false;
      await writePng(buf);
      return true;
    });
    ipcMain.handle("laji-snip:download", async (event, dataBase64: unknown) => {
      if (!fromOverlay(event.sender.id) || typeof dataBase64 !== "string" || !win) return false;
      const buf = decodePng(dataBase64);
      if (!buf) return false;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const picked = await dialog.showSaveDialog(win, {
        defaultPath: `laji-snip-${stamp}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (picked.canceled || !picked.filePath) return false;
      await fs.promises.writeFile(picked.filePath, buf);
      return true;
    });
    ipcMain.handle("laji-snip:finish", async (event, dataBase64: unknown) => {
      if (!fromOverlay(event.sender.id) || typeof dataBase64 !== "string") return false;
      const buf = decodePng(dataBase64);
      if (!buf) return false;
      try {
        await writePng(buf);
      } catch (err) {
        opts.log.warn(`snip copy failed: ${err instanceof Error ? err.message : String(err)}`);
        close();
        focusMain();
        notice("error", copyFor("复制到剪贴板失败。", "Couldn't copy to the clipboard."));
        return false;
      }
      close();
      focusMain();
      return true;
    });
    ipcMain.handle("laji-snip:cancel", (event) => {
      if (!fromOverlay(event.sender.id)) return false;
      // Also stop a scrolling capture that is still driving the wheel.
      scrollStop = true;
      scrollPng = null;
      close();
      pending = null;
      return true;
    });
    ipcMain.handle("laji-snip:load", (event) => {
      if (!fromOverlay(event.sender.id)) return null;
      return pending;
    });
  };

  const capture = async (): Promise<{
    session: SnipSession;
    bounds: Electron.Rectangle;
    targets: ScrollTargetWindow[];
  } | null> => {
    const listed = listTopLevelWindows(opts.log);
    const cursor = screen.getCursorScreenPoint();
    const foreground = listed.find((w) => w.foreground);
    const anchor = foreground
      ? screen.screenToDipPoint({
          x: (foreground.rect.left + foreground.rect.right) / 2,
          y: (foreground.rect.top + foreground.rect.bottom) / 2,
        })
      : cursor;
    const display = screen.getDisplayNearestPoint(anchor);
    const displays = screen.getAllDisplays();
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.max(1, Math.round(display.size.width * display.scaleFactor)),
        height: Math.max(1, Math.round(display.size.height * display.scaleFactor)),
      },
    });
    const index = displays.findIndex((d) => d.id === display.id);
    const source =
      sources.find((s) => s.display_id === String(display.id)) ??
      (index >= 0 ? sources[index] : undefined) ??
      sources[0];
    if (!source || source.thumbnail.isEmpty()) return null;
    const displayBox: Box = {
      x: display.bounds.x,
      y: display.bounds.y,
      w: display.bounds.width,
      h: display.bounds.height,
    };
    const toDip = (x: number, y: number) => screen.screenToDipPoint({ x, y });
    const windows: SnipWindow[] = [];
    for (const item of listed) {
      const clipped = clipToDisplay(physicalToDipBox(item.rect, toDip), displayBox);
      if (!clipped) continue;
      windows.push({ ...clipped, title: item.title });
    }
    const initial = foreground ? clipToDisplay(physicalToDipBox(foreground.rect, toDip), displayBox) : null;
    return {
      session: { imageDataUrl: source.thumbnail.toDataURL(), windows, initial },
      bounds: display.bounds,
      // Kept for the scrolling capture: the overlay is created after this list, so it describes the
      // window stack the user sees, complete with handles.
      targets: listed.map((w) => ({
        hwnd: w.hwnd,
        left: w.rect.left,
        top: w.rect.top,
        right: w.rect.right,
        bottom: w.rect.bottom,
      })),
    };
  };

  let pending: SnipSession | null = null;
  let pendingBounds: Electron.Rectangle | null = null;
  let pendingTargets: ScrollTargetWindow[] = [];

  const openInner = async (): Promise<void> => {
    ensureIpc();
    let captured: { session: SnipSession; bounds: Electron.Rectangle; targets: ScrollTargetWindow[] } | null;
    try {
      captured = await capture();
    } catch (err) {
      opts.log.warn(`snip capture failed: ${err instanceof Error ? err.message : String(err)}`);
      captured = null;
    }
    if (!captured) {
      notice("error", copyFor("截图失败。", "Screenshot failed."));
      return;
    }
    pending = captured.session;
    pendingBounds = captured.bounds;
    pendingTargets = captured.targets;
    const bounds = captured.bounds;
    const page = path.join(opts.distDir, "snip", "overlay.html");
    if (!fs.existsSync(page)) {
      opts.log.error(`snip overlay missing: ${page}`);
      notice("error", copyFor("截图界面缺失。", "Screenshot UI is missing."));
      return;
    }
    const overlay = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      // Must be able to enter fullscreen so Windows does not clamp the window to the work area.
      fullscreenable: true,
      enableLargerThanScreen: true,
      thickFrame: false,
      hasShadow: false,
      roundedCorners: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      show: false,
      autoHideMenuBar: true,
      title: "Laji",
      webPreferences: {
        preload: path.join(opts.distDir, "preload", "snip.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    win = overlay;
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlay.once("ready-to-show", () => {
      if (overlay.isDestroyed()) return;
      // A normal window stops above the taskbar, so the frozen bitmap (which includes
      // the taskbar) is squeezed into the work area and the live taskbar stays visible.
      coverFullDisplay(overlay, bounds, opts.log);
      overlay.show();
      coverFullDisplay(overlay, bounds, opts.log);
      // The overlay now shows the live desktop, so it must never appear in a capture of it.
      setCaptureExcluded(overlay, true, opts.log);
      overlay.focus();
    });
    overlay.on("closed", () => {
      if (win === overlay) {
        win = null;
        pending = null;
        pendingBounds = null;
        pendingTargets = [];
      }
    });
    await overlay.loadFile(page);
  };

  return {
    open(): Promise<void> {
      if (win && !win.isDestroyed()) {
        win.focus();
        return Promise.resolve();
      }
      if (opening) return opening;
      opening = openInner().finally(() => {
        opening = null;
      });
      return opening;
    },
    install(): void {
      ensureIpc();
      const ok = globalShortcut.register(SNIP_ACCELERATOR, () => {
        void this.open();
      });
      if (!ok) opts.log.warn(`screenshot shortcut ${SNIP_ACCELERATOR} is already taken`);
      else opts.log.info(`screenshot shortcut ${SNIP_ACCELERATOR}`);
    },
    dispose(): void {
      globalShortcut.unregister(SNIP_ACCELERATOR);
      close();
    },
  };
}
