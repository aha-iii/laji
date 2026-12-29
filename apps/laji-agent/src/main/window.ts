// Main window: renderer isolation (contextIsolation + sandbox, no Node), strict
// CSP injected on every response, navigation and window.open locked down, and
// window geometry remembered across launches (state.json `windowBounds`).

import { app, BrowserWindow, screen, session, shell } from "electron";
import * as path from "node:path";
import { platform } from "node:process";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { WindowBounds } from "../shared/state";
import { WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH, boundsOnScreen } from "../shared/state";
import { isPrototypePreviewUrl } from "../shared/prototype-preview-path";
import { contentSecurityPolicy } from "./csp";
import { attachEditContextMenu } from "./edit-context-menu";
import { packChromeColors } from "./skin-packs";
import {
  DEV_RENDERER_STALL_MS,
  stalledDevLoadAction,
} from "./dev-renderer-load";

const DEFAULT_WIDTH = 1380;
const DEFAULT_HEIGHT = 880;
/** Geometry changes arrive per pixel while dragging; persist once the user stops. */
const BOUNDS_SAVE_DEBOUNCE_MS = 400;
/** Matches `.nd-app-chrome` min-height so window controls sit on the title-bar row. */
export const TITLE_BAR_OVERLAY_HEIGHT = 40;

/** terminal 皮肤各配色变体的原生 caption 配色。color 必须取 terminal.css 的
 * `--laji-tty-panel`（.nd-app-chrome 菜单栏条的同款背景），不能用 bg——
 * 两者在深色系里几乎不可分，Acme 这类浅色变体会露出一条异色角。 */
const TTY_ACCENT_CHROME: Record<string, { color: string; symbolColor: string }> = {
  green: { color: "#0d100d", symbolColor: "#3dff88" },
  amber: { color: "#100d08", symbolColor: "#ffc14d" },
  lajiDark: { color: "#0e0d11", symbolColor: "#b9a8ff" },
  acme: { color: "#eaffff", symbolColor: "#000000" },
  lajiWhite: { color: "#ffffff", symbolColor: "#2a2738" },
  modern: { color: "#161b22", symbolColor: "#c9d1d9" },
  laji: { color: "#12101a", symbolColor: "#b9a8ff" },
};

/** mystic 皮肤各配色变体的原生 caption 配色：color 取 mystic.css 的 --ms-panel，
 * symbolColor 取该变体的 --ms-gold（与 chrome 条金线/金字同源）。 */
const MYSTIC_ACCENT_CHROME: Record<string, { color: string; symbolColor: string }> = {
  xuanjin: { color: "#1c1610", symbolColor: "#d4af37" },
  zhusha: { color: "#1f1210", symbolColor: "#e05a3a" },
  ziwei: { color: "#171220", symbolColor: "#a078e0" },
};

/** glass 皮肤各配色的原生 caption 配色：color 取 glass.css 各变体的面板底色，
 *  symbolColor 取同变体的正文色。浅色玻璃（paper / seaglass / dawn / moss）用白底深字，
 *  否则 caption 会在浅色界面上成为一块深色角。 */
const GLASS_ACCENT_CHROME: Record<string, { color: string; symbolColor: string }> = {
  abyss: { color: "#061729", symbolColor: "#e6f5ff" },
  graphite: { color: "#1e1e1e", symbolColor: "#e4e4e4" },
  paper: { color: "#ffffff", symbolColor: "#24292f" },
  calm: { color: "#061620", symbolColor: "#e6f4f9" },
  aurora: { color: "#05070f", symbolColor: "#eaeaf9" },
  celadon: { color: "#152124", symbolColor: "#eff5f2" },
  verdigris: { color: "#0a1512", symbolColor: "#eef5ee" },
  mint: { color: "#04140f", symbolColor: "#e4fff4" },
  coral: { color: "#180c09", symbolColor: "#ffe9e2" },
  lilac: { color: "#0c0918", symbolColor: "#efe7ff" },
  polar: { color: "#050a12", symbolColor: "#eaf1ff" },
  seaglass: { color: "#ffffff", symbolColor: "#2b3d46" },
  dawn: { color: "#ffffff", symbolColor: "#2b3d46" },
  moss: { color: "#ffffff", symbolColor: "#2b3d46" },
};

/** 无配色变体的内置皮肤：内置皮肤在 userData/skins 下没有 skin.json，`packChromeColors`
 *  读不到任何声明，于是无论切到哪套皮肤，原生 caption 条一律落到 `fallback` 的中性
 *  #181818/#cccccc —— 与皮肤铺的海色对不上，就是「右上角不随主题」的那一块。
 *  色值取各皮肤铺在页面顶部的底色（whale-pond = --wp-abyss），符号取其正文色。 */
const BUILTIN_SKIN_CHROME: Record<string, { color: string; symbolColor: string }> = {
  // whale-pond 的 body 在 --wp-abyss 上又叠了一层青光 radial-gradient，页面顶部实算
  // 是 #0a2942，不是纯 --wp-abyss #03080f；取后者会让原生条成为一块比主区更黑的角。
  "whale-pond": { color: "#0a2942", symbolColor: "#dff2ff" },
};

export function titleBarOverlayColors(
  theme: "light" | "dark",
  dimmed = false,
  workbenchSkin = "",
  accent = "green",
  chromeColor = "",
): { color: string; symbolColor: string } {
  // terminal 皮肤：原生 caption 条跟随该配色的 CRT 底色，窗控符号用同色系前景。
  // mystic 皮肤：跟随玄门面板底色 + 各变体的主题金。皮肤包：用包清单声明的 chrome 配色。
  // 壁纸模式：渲染层按「壁纸顶部主色 + scrim」算出 chromeColor 覆写底色（caption 不能透明，
  // 用近似底色融入壁纸），窗控符号按该底色的亮度自动取深/浅。
  const fallback = theme === "dark" ? { color: "#181818", symbolColor: "#cccccc" } : { color: "#ffffff", symbolColor: "#24292f" };
  let base: { color: string; symbolColor: string };
  const builtinChrome = BUILTIN_SKIN_CHROME[workbenchSkin];
  if (/^#[0-9a-fA-F]{6}$/.test(chromeColor)) {
    base = { color: chromeColor, symbolColor: symbolForTint(chromeColor) };
  } else if (workbenchSkin === "terminal") {
    base = TTY_ACCENT_CHROME[accent] ?? TTY_ACCENT_CHROME.green ?? fallback;
  } else if (workbenchSkin === "mystic") {
    base = MYSTIC_ACCENT_CHROME[accent] ?? MYSTIC_ACCENT_CHROME.xuanjin ?? fallback;
  } else if (workbenchSkin === "glass") {
    base = GLASS_ACCENT_CHROME[accent] ?? GLASS_ACCENT_CHROME.abyss ?? fallback;
  } else if (builtinChrome) {
    base = builtinChrome;
  } else if (workbenchSkin !== "default" && workbenchSkin !== "food") {
    base = packChromeColors(app.getPath("userData"), workbenchSkin, accent) ?? fallback;
  } else {
    base = fallback;
  }
  if (!dimmed) return base;
  // While a full-screen modal dims the page (backdrop rgba(0,0,0,0.35)), the
  // OS-painted caption strip would stay undimmed and stick out as a bright
  // corner. Pre-multiply the same factor so it dims together with the chrome.
  return { ...base, color: dimHex(base.color, 0.65) };
}

/** 壁纸 tint 的窗控符号色：按底色相对亮度取深（浅底）/浅（深底）。 */
function symbolForTint(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum > 0.5 ? "#4a4553" : "#d9d7e0";
}

function dimHex(hex: string, factor: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const ch = (v: number) => Math.round(v * factor).toString(16).padStart(2, "0");
  return `#${ch((n >> 16) & 0xff)}${ch((n >> 8) & 0xff)}${ch(n & 0xff)}`;
}

/**
 * Last overlay state applied to each window. Many callers only know the *theme*
 * (settings reloads via `applySettings()`, OS theme flips via `nativeTheme`),
 * and each of them used to re-apply the undimmed colours while a modal was open
 * — which flipped the caption strip back to bright white mid-dialog. `dimmed` is
 * therefore sticky: passing `undefined` keeps whatever the window already has.
 */
const overlayState = new WeakMap<BrowserWindow, { dimmed: boolean }>();

/** Sync overlay tint when the user switches light/dark (Windows/Linux only). */
export function applyTitleBarOverlay(
  win: BrowserWindow,
  theme: "light" | "dark",
  dimmed?: boolean,
  workbenchSkin = "",
  accent = "green",
  chromeColor = "",
): void {
  if (platform !== "win32" && platform !== "linux") return;
  if (typeof win.setTitleBarOverlay !== "function") return;
  const next = { dimmed: dimmed ?? overlayState.get(win)?.dimmed ?? false };
  overlayState.set(win, next);
  win.setTitleBarOverlay({
    ...titleBarOverlayColors(theme, next.dimmed, workbenchSkin, accent, chromeColor),
    height: TITLE_BAR_OVERLAY_HEIGHT,
  });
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
  /** When false, `ready-to-show` does not call `show()` (startup splash gate). */
  showOnReady?: boolean;
  onBounds: (bounds: WindowBounds) => void;
  log: Logger;
}

export function installContentSecurityPolicy(devServerUrl: string | null): void {
  const csp = contentSecurityPolicy(devServerUrl);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (isPrototypePreviewUrl(details.url)) {
      // Prototype documents supply their own restricted policy from the media protocol.
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp] } });
  });
}

/**
 * 默认窗口几何：首选尺寸装不下就铺满工作区（与系统夹取后的既有观感一致，小屏不变小），装得下
 * 则取「首选」与「工作区 × fraction」的较大值——写死 1380×880 时 4K/5K 上会明显偏小。
 */
function fitToWorkArea(
  work: { width: number; height: number },
  fraction: number,
  preferred: { width: number; height: number },
): { width: number; height: number } {
  const fit = (area: number, want: number, min: number) => {
    const sized = area <= want ? area : Math.max(want, Math.round(area * fraction));
    return Math.max(Math.min(min, area), sized);
  };
  return {
    width: fit(work.width, preferred.width, WINDOW_MIN_WIDTH),
    height: fit(work.height, preferred.height, WINDOW_MIN_HEIGHT),
  };
}

export function createMainWindow(opts: WindowOptions): BrowserWindow {
  const work = screen.getPrimaryDisplay().workArea;
  const fallback = fitToWorkArea(work, 0.86, { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT });
  const remembered = boundsOnScreen(opts.bounds, screen.getAllDisplays());
  const win = new BrowserWindow({
    width: remembered?.width ?? fallback.width,
    height: remembered?.height ?? fallback.height,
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
  attachEditContextMenu(win);
  win.webContents.on("will-frame-navigate", (event) => {
    if (isPrototypePreviewUrl(event.frame?.url) || isPrototypePreviewUrl(event.initiator?.url)) {
      event.preventDefault();
    }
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
  const showOnReady = opts.showOnReady !== false;
  win.once("ready-to-show", () => {
    if (remembered?.maximized) win.maximize();
    if (showOnReady) win.show();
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

  const rendererIndex = path.join(opts.distDir, "renderer", "index.html");
  let devLoadFallback = false;
  let devLoadInFlight = false;
  let devLoadFinished = false;
  let devLoadAttempt = 0;
  /** Bumped on every `loadDevRenderer` entry so a superseded `loadURL` rejection does not retry twice. */
  let devLoadGeneration = 0;
  let devLoadStall: NodeJS.Timeout | null = null;

  const revealIfHidden = (): void => {
    if (!showOnReady || win.isDestroyed() || win.isVisible()) return;
    if (remembered?.maximized) win.maximize();
    win.show();
  };

  const clearDevLoadStall = (): void => {
    if (devLoadStall) clearTimeout(devLoadStall);
    devLoadStall = null;
  };

  const loadPackagedRenderer = (reason: string): void => {
    clearDevLoadStall();
    devLoadFallback = true;
    opts.log.warn(`loading packaged renderer (${reason}) — run build:renderer if UI looks stale`);
    void win.loadFile(rendererIndex).catch((err: unknown) => {
      opts.log.error(`loadFile failed: ${describeLoadError(err)}`);
    });
  };

  const loadDevRenderer = async (attempt = 0): Promise<void> => {
    if (!opts.devServerUrl || win.isDestroyed()) return;
    devLoadAttempt = attempt;
    const generation = ++devLoadGeneration;
    const agentUrl = `${opts.devServerUrl.replace(/\/$/, "")}/index.html`;
    devLoadInFlight = true;
    clearDevLoadStall();
    devLoadStall = setTimeout(() => {
      if (win.isDestroyed() || devLoadFinished || devLoadFallback || generation !== devLoadGeneration) return;
      const action = stalledDevLoadAction(attempt);
      opts.log.warn(
        `dev renderer still loading after ${DEV_RENDERER_STALL_MS}ms (${agentUrl}); ${action}`,
      );
      revealIfHidden();
      // Supersede the hung `loadURL` promise so its rejection does not start a second retry.
      devLoadGeneration += 1;
      try {
        win.webContents.stop();
      } catch (err: unknown) {
        opts.log.warn(`stop hung navigation failed: ${describeLoadError(err)}`);
      }
      if (action === "retry") {
        void loadDevRenderer(attempt + 1);
        return;
      }
      loadPackagedRenderer("dev renderer stalled");
      revealIfHidden();
    }, DEV_RENDERER_STALL_MS);
    try {
      await win.loadURL(agentUrl);
      if (generation !== devLoadGeneration) return;
      devLoadFallback = false;
    } catch (err: unknown) {
      if (generation !== devLoadGeneration || win.isDestroyed()) return;
      const maxAttempts = 3;
      if (attempt < maxAttempts - 1) {
        const delayMs = (attempt + 1) * 1000;
        opts.log.warn(
          `loadURL failed (${describeLoadError(err)}); retry ${attempt + 2}/${maxAttempts} in ${delayMs}ms (${agentUrl})`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (generation !== devLoadGeneration) return;
        return loadDevRenderer(attempt + 1);
      }
      opts.log.error(`loadURL failed after ${maxAttempts} attempts: ${describeLoadError(err)} (${agentUrl})`);
      loadPackagedRenderer("vite unreachable");
      revealIfHidden();
    } finally {
      if (generation === devLoadGeneration) devLoadInFlight = false;
    }
  };

  if (opts.devServerUrl) {
    const onNetworkServiceGone = (
      _event: Electron.Event,
      details: { type: string; reason: string; name?: string; serviceName?: string },
    ): void => {
      if (details.type !== "Utility") return;
      const label = `${details.name ?? ""} ${details.serviceName ?? ""}`;
      if (!/network/i.test(label)) return;
      if (win.isDestroyed() || devLoadFinished || devLoadFallback) return;
      opts.log.warn(`network service ended (${details.reason}); reloading dev renderer`);
      revealIfHidden();
      devLoadGeneration += 1;
      try {
        win.webContents.stop();
      } catch (err: unknown) {
        opts.log.warn(`stop hung navigation failed: ${describeLoadError(err)}`);
      }
      const action = stalledDevLoadAction(devLoadAttempt);
      if (action === "retry") {
        void loadDevRenderer(devLoadAttempt + 1);
        return;
      }
      loadPackagedRenderer("network service crashed");
      revealIfHidden();
    };
    app.on("child-process-gone", onNetworkServiceGone);
    win.once("closed", () => {
      app.removeListener("child-process-gone", onNetworkServiceGone);
    });
    void loadDevRenderer();
  } else {
    loadPackagedRenderer("production");
  }
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    opts.log.error(`renderer did-fail-load ${code} ${desc} ${url}`);
    if (opts.devServerUrl && !devLoadFallback && !devLoadInFlight && code !== -3) {
      loadPackagedRenderer("did-fail-load");
    }
  });
  if (opts.devServerUrl) {
    win.webContents.on("console-message", (event) => {
      opts.log.info(`[renderer] ${event.message} (${event.sourceId}:${event.lineNumber})`);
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
  const logChildExit = (_event: Electron.Event, details: Electron.Details) => {
    if (details.type === "GPU") return;
    opts.log.error(`child process gone: ${details.type} ${details.reason}`);
  };
  app.on("child-process-gone", logChildExit);
  win.once("closed", () => app.removeListener("child-process-gone", logChildExit));

  win.webContents.on("did-finish-load", () => {
    devLoadFinished = true;
    clearDevLoadStall();
    rendererReloadAttempts = 0;
    // `ready-to-show` is skipped when the first paint is dropped (hidden window +
    // network-service restart). A finished document is enough to show the window.
    revealIfHidden();
  });

  return win;
}

const EDITOR_DEFAULT_WIDTH = 1200;
const EDITOR_DEFAULT_HEIGHT = 780;

export interface EditorWindowOptions extends Omit<WindowOptions, "bounds" | "onBounds"> {
  /** Place near an existing window (e.g. Agent) instead of maximizing or filling the screen. */
  anchor?: BrowserWindow | null;
}

/** Editor window: same isolation as Agent, loads `editor.html` (Workbench full screen). */
export function createEditorWindow(opts: EditorWindowOptions): BrowserWindow {
  const work = screen.getPrimaryDisplay().workArea;
  const { width, height } = fitToWorkArea(work, 0.7, {
    width: EDITOR_DEFAULT_WIDTH,
    height: EDITOR_DEFAULT_HEIGHT,
  });

  let x: number | undefined;
  let y: number | undefined;
  const anchor = opts.anchor && !opts.anchor.isDestroyed() ? opts.anchor : null;
  if (anchor) {
    const b = anchor.getBounds();
    x = Math.min(Math.max(work.x, b.x + 32), work.x + work.width - width);
    y = Math.min(Math.max(work.y, b.y + 32), work.y + work.height - height);
  }

  const win = new BrowserWindow({
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    title: "Laji Editor",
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
    if (x === undefined) win.center();
    win.show();
  });

  attachEditContextMenu(win);
  const editorUrl = opts.devServerUrl
    ? `${opts.devServerUrl.replace(/\/$/, "")}/editor.html`
    : null;
  if (editorUrl) {
    void win.loadURL(editorUrl).catch((err: unknown) => {
      opts.log.error(`loadURL failed: ${describeLoadError(err)} (${editorUrl})`);
    });
  } else {
    void win.loadFile(path.join(opts.distDir, "renderer", "editor.html")).catch((err: unknown) => {
      opts.log.error(`loadFile failed: ${describeLoadError(err)}`);
    });
  }
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    opts.log.error(`editor did-fail-load ${code} ${desc} ${url}`);
  });

  return win;
}

const ZAOMENG_DEFAULT_WIDTH = 1180;
const ZAOMENG_DEFAULT_HEIGHT = 800;

/** Standalone Zaomeng AI client window: same isolation as the Agent, loads `zaomeng.html`. */
export function createZaomengWindow(opts: EditorWindowOptions): BrowserWindow {
  const work = screen.getPrimaryDisplay().workArea;
  const { width, height } = fitToWorkArea(work, 0.7, {
    width: ZAOMENG_DEFAULT_WIDTH,
    height: ZAOMENG_DEFAULT_HEIGHT,
  });

  let x: number | undefined;
  let y: number | undefined;
  const anchor = opts.anchor && !opts.anchor.isDestroyed() ? opts.anchor : null;
  if (anchor) {
    const b = anchor.getBounds();
    x = Math.min(Math.max(work.x, b.x + 32), work.x + work.width - width);
    y = Math.min(Math.max(work.y, b.y + 32), work.y + work.height - height);
  }

  const win = new BrowserWindow({
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    title: "Zaomeng AI",
    icon: opts.iconPath ?? undefined,
    backgroundColor: opts.theme === "dark" ? "#09090e" : "#ffffff",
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
    if (x === undefined) win.center();
    win.show();
  });

  attachEditContextMenu(win);
  const zaomengUrl = opts.devServerUrl
    ? `${opts.devServerUrl.replace(/\/$/, "")}/zaomeng.html`
    : null;
  if (zaomengUrl) {
    void win.loadURL(zaomengUrl).catch((err: unknown) => {
      opts.log.error(`loadURL failed: ${describeLoadError(err)} (${zaomengUrl})`);
    });
  } else {
    void win.loadFile(path.join(opts.distDir, "renderer", "zaomeng.html")).catch((err: unknown) => {
      opts.log.error(`loadFile failed: ${describeLoadError(err)}`);
    });
  }
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    opts.log.error(`zaomeng did-fail-load ${code} ${desc} ${url}`);
  });

  return win;
}

function describeLoadError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
