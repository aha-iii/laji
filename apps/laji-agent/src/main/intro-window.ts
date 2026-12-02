// Startup intro: a full-screen video splash, played on every launch (dev included).
//
// Ported from the DSH `deepseek-splash-animation` plugin (`shell.overlay`): cover-fit
// video, 320 ms fade in, 300 ms fade out on `ended`, a skip button, and a rescue
// timer for videos that never report a length. It is a separate always-on-top
// window rather than an in-page overlay because the boot sequence here gates the
// main window behind the engine — the animation has to be visible before that
// window exists at all.
//
// The intro never blocks startup: ended, skipped, failed, crashed and capped all
// resolve the same promise, and the engine boots in parallel regardless.

import { BrowserWindow, ipcMain, screen } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { Locale } from "../shared/settings";

/** Cap used until the renderer reports the real media length (`loadedmetadata`). */
const DEFAULT_CAP_MS = 15_000;
const CAP_SLACK_MS = 5_000;

export interface IntroControllerOptions {
  distDir: string;
  iconPath: string | null;
  locale: Locale;
  log: Logger;
}

export interface IntroController {
  /** Resolves when the animation is over (ended / skipped / failed). Never rejects. */
  readonly done: Promise<void>;
  /**
   * Resolves once the window has painted (or the intro already finished / failed).
   *
   * 启动流程用它把重活（内置包整包复制）排到首帧之后：实测桌宠包 2.77 GB 的复制
   * 会跟视频抢磁盘，能稳惉动画 20 s 才出画。也带便提失败（资源缺失、渲染器崩溃）时兑现，
   * 保证它永远不会把启动挂住。
   */
  readonly shown: Promise<void>;
  close(): void;
}

/** Escape hatch for tests and for anyone who wants the old start-to-window path. */
export function shouldPlayIntro(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LAJI_SKIP_INTRO !== "1";
}

/** Cap for a video of a known length; exported for the unit test. */
export function introCapFor(lengthSeconds: number | null): number {
  if (lengthSeconds === null || !Number.isFinite(lengthSeconds) || lengthSeconds <= 0) {
    return DEFAULT_CAP_MS;
  }
  return lengthSeconds * 1000 + CAP_SLACK_MS;
}

export function createIntroController(opts: IntroControllerOptions): IntroController {
  let win: BrowserWindow | null = null;
  let settled = false;
  let capTimer: NodeJS.Timeout | null = null;
  let shownSettled = false;
  let shownTimer: NodeJS.Timeout | null = null;
  let resolveDone: () => void = () => undefined;
  let resolveShown: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const shown = new Promise<void>((resolve) => {
    resolveShown = resolve;
  });

  const markShown = (): void => {
    if (shownTimer) {
      clearTimeout(shownTimer);
      shownTimer = null;
    }
    if (shownSettled) return;
    shownSettled = true;
    resolveShown();
  };

  const clearCap = (): void => {
    if (capTimer) {
      clearTimeout(capTimer);
      capTimer = null;
    }
  };

  const settle = (): void => {
    if (settled) return;
    settled = true;
    clearCap();
    markShown();
    ipcMain.removeListener("intro:done", onDone);
    ipcMain.removeListener("intro:duration", onDuration);
    if (win && !win.isDestroyed()) {
      win.hide();
      win.destroy();
    }
    win = null;
    resolveDone();
  };

  function onDone(event: Electron.IpcMainEvent, reason: unknown): void {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    const code = typeof reason === "string" ? reason.replace(/[^a-z]/gi, "").slice(0, 16) : "";
    opts.log.info(`startup intro finished: ${code || "unknown"}`);
    settle();
  }

  function onDuration(event: Electron.IpcMainEvent, seconds: unknown): void {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (typeof seconds !== "number") return;
    clearCap();
    const cap = introCapFor(seconds);
    capTimer = setTimeout(() => {
      opts.log.warn(`startup intro hit its ${cap}ms cap; continuing startup`);
      settle();
    }, cap);
  }

  const armCap = (ms: number): void => {
    clearCap();
    capTimer = setTimeout(() => {
      opts.log.warn(`startup intro hit its ${ms}ms cap; continuing startup`);
      settle();
    }, ms);
  };

  const splashFile = path.join(opts.distDir, "splash", "intro.html");
  if (!fs.existsSync(splashFile)) {
    opts.log.warn(`startup intro skipped: missing asset ${splashFile}`);
    settled = true;
    markShown();
    resolveDone();
    return { done, shown, close: () => undefined };
  }

  const langParam = opts.locale === "zh-CN" ? "zh-CN" : "en";

  try {
    const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
    win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: "#000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      autoHideMenuBar: true,
      title: "Laji Agent",
      icon: opts.iconPath ?? undefined,
      webPreferences: {
        preload: path.join(opts.distDir, "preload", "intro.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // The clip must keep decoding while the engine steals focus, otherwise the
        // animation stutters exactly when the main window is created behind it.
        backgroundThrottling: false,
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    win.setMenuBarVisibility(false);
    // Above the main window the engine is about to reveal. The window is destroyed
    // the moment the animation ends, so nothing lingers on top.
    win.setAlwaysOnTop(true, "screen-saver");

    ipcMain.on("intro:done", onDone);
    ipcMain.on("intro:duration", onDuration);
    armCap(DEFAULT_CAP_MS);

    win.once("ready-to-show", () => {
      if (!win || win.isDestroyed()) return;
      win.show();
      markShown();
    });
    win.on("closed", () => {
      settle();
    });
    win.webContents.on("render-process-gone", () => {
      opts.log.warn("startup intro renderer gone; continuing startup");
      settle();
    });
    win.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame) return;
      opts.log.warn(`startup intro failed to load (${code} ${description}); continuing startup`);
      settle();
    });

    void win.loadFile(splashFile, { query: { lang: langParam } }).catch((err: unknown) => {
      opts.log.warn(`startup intro load failed: ${String(err)}`);
      settle();
    });

    // `ready-to-show` 在极端情况下可能永远不来（显卡 / 透明层异常）；3 s 后无论如何
    // 放行启动里排在动画后面的步骤，动画本身继续播。
    shownTimer = setTimeout(markShown, 3000);
  } catch (err) {
    opts.log.warn(`startup intro failed to open: ${String(err)}`);
    settle();
  }

  return { done, shown, close: settle };
}
