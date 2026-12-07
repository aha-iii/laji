// 右下角审批通知窗：主窗不在前台时，用一张能直接决策的小卡替代只有两行字的系统通知。
//
// 为什么不用 Electron 的 `Notification.actions`：它只在 macOS 生效；Windows 原生 toast
// 不支持动态按钮，而这里要的正是「写清是什么事 + 允许/拒绝/全部允许」。
//
// 行为约定（与 `ApprovalDock` 对齐）：
// - 三档按钮各发一次 `session.approve(..., source = "notification")`；
// - ✕ 只藏这一条，不拒绝：daemon 侧仍是 pending，会话里的审批卡还在；
// - 多条排队时一次只站一张，决策后自动顶上下一条；
// - 主窗回到前台时不再弹（此时坞就在眼前，再弹一遍是打扰）。

import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  APPROVAL_TOAST_CHANNELS,
  type ApprovalToastChoice,
  type ApprovalToastItem,
  type ApprovalToastRequest,
  type ApprovalToastView,
} from "../shared/approval-toast";

export interface ApprovalToastOptions {
  distDir: string;
  /** 非空时页面走 vite dev server（与主窗同源），否则用 dist 里的产物。 */
  devServerUrl?: string | null;
  log: Logger;
  /** 当前界面语言（`zh-CN` / `en`）：文案由渲染端用共享词表查。 */
  locale: () => string;
  /** 当前界面明暗：通知卡跟主窗一起换主题。 */
  theme?: () => "light" | "dark";
  /** 贴哪块工作区的右下角；缺省主屏。 */
  workArea?: () => Electron.Rectangle;
  /** 主窗里有这张卡可跳（存在时才显示「在会话中查看」）。 */
  onLocate?: (item: ApprovalToastItem) => void;
  onDecision: (request: ApprovalToastRequest, choice: ApprovalToastChoice) => void;
}

export interface ApprovalToastController {
  /** 新条目到达：入队并（空闲时）显示。 */
  enqueue(item: ApprovalToastItem): void;
  /** 这条审批已被处理（任意来源），把它从队列/展示位摘掉。 */
  dismiss(callId: string): void;
  dispose(): void;
}

const WIDTH = 388;
const MARGIN = 18;
const MIN_HEIGHT = 144;
const MAX_HEIGHT = 560;

export function createApprovalToastController(opts: ApprovalToastOptions): ApprovalToastController {
  let win: BrowserWindow | null = null;
  let ready = false;
  let height = MIN_HEIGHT;
  const queue: ApprovalToastItem[] = [];
  const workArea = (): Electron.Rectangle => opts.workArea?.() ?? screen.getPrimaryDisplay().workArea;

  const current = (): ApprovalToastItem | null => queue[0] ?? null;

  const applyBounds = (w: BrowserWindow): void => {
    if (w.isDestroyed()) return;
    const wa = workArea();
    const h = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)));
    w.setBounds({
      x: Math.round(wa.x + wa.width - WIDTH - MARGIN),
      y: Math.round(wa.y + wa.height - h - MARGIN),
      width: WIDTH,
      height: h,
    });
  };

  const view = (item: ApprovalToastItem): ApprovalToastView => ({
    item,
    queued: Math.max(0, queue.length - 1),
    locale: opts.locale(),
    theme: opts.theme?.() ?? "dark",
  });

  const render = (): void => {
    const w = win;
    const head = current();
    if (!w || w.isDestroyed()) return;
    if (!head) {
      w.hide();
      return;
    }
    if (!ready) return;
    w.webContents.send(APPROVAL_TOAST_CHANNELS.update, view(head));
  };

  const showCurrent = (): void => {
    const w = win;
    if (!w || w.isDestroyed()) return;
    render();
    if (!ready || !current()) return;
    applyBounds(w);
    // showInactive：不抢焦点（用户可能正在别的应用里敲字），但窗口本身可点。
    w.showInactive();
    w.setAlwaysOnTop(true, "floating");
  };

  const ensureWindow = (): BrowserWindow => {
    if (win && !win.isDestroyed()) return win;
    ready = false;
    const created = new BrowserWindow({
      width: WIDTH,
      height: MIN_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // 透明窗关掉系统阴影：macOS 会在窗口矩形上留一圈方形的影子/描边，
      // 看起来就像卡片外面套了个壳。阴影全交给 CSS 的 box-shadow。
      hasShadow: false,
      title: "Laji",
      webPreferences: {
        preload: path.join(opts.distDir, "preload", "approval-toast.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    win = created;
    created.setBackgroundColor("#00000000");
    created.setMenuBarVisibility(false);
    created.setAlwaysOnTop(true, "floating");
    created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    created.on("closed", () => {
      win = null;
      ready = false;
    });
    created.webContents.on("did-finish-load", () => {
      ready = true;
      applyBounds(created);
      // 加载完成可能晚于入队：补一次当前条目。
      if (current()) showCurrent();
    });
    created.webContents.on("did-fail-load", (_event, code, description) => {
      opts.log.warn(`approval toast failed to load (${code}: ${description})`);
      created.hide();
    });

    const devUrl = opts.devServerUrl?.replace(/\/$/, "");
    const file = path.join(opts.distDir, "renderer", "approval-toast.html");
    if (devUrl) {
      void created.loadURL(`${devUrl}/approval-toast.html`).catch(() => {
        void created.loadFile(file).catch((err: unknown) => {
          opts.log.warn(`approval toast page missing: ${String(err)}`);
        });
      });
    } else {
      void created.loadFile(file).catch((err: unknown) => {
        opts.log.warn(`approval toast page missing: ${String(err)}`);
      });
    }
    return created;
  };

  /** 只接受来自这块通知窗自己的 IPC。 */
  const fromToast = (event: IpcMainEvent): boolean => {
    const w = win;
    if (!w || w.isDestroyed()) return false;
    return event.sender === w.webContents;
  };

  ipcMain.on(APPROVAL_TOAST_CHANNELS.decision, (event, choice: unknown) => {
    if (!fromToast(event)) return;
    const head = current();
    if (!head || head.kind !== "approval") return;
    if (choice !== "allow" && choice !== "deny" && choice !== "allowAll") return;
    opts.onDecision(head, choice);
    dismiss(head.callId);
  });

  ipcMain.on(APPROVAL_TOAST_CHANNELS.close, (event) => {
    if (!fromToast(event)) return;
    const head = current();
    if (head) dismiss(head.callId);
  });

  ipcMain.on(APPROVAL_TOAST_CHANNELS.locate, (event) => {
    if (!fromToast(event)) return;
    const head = current();
    if (!head) return;
    opts.onLocate?.(head);
    dismiss(head.callId);
  });

  ipcMain.on(APPROVAL_TOAST_CHANNELS.height, (event, value: unknown) => {
    if (!fromToast(event)) return;
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    const next = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, value)));
    if (Math.abs(next - height) < 1) return;
    height = next;
    if (win && !win.isDestroyed()) {
      applyBounds(win);
      // 跟着内容改窗口高度的瞬间，合成层会留下上一帧的残影，强制重绘一次。
      win.webContents.invalidate();
    }
  });

  function dismiss(callId: string): void {
    const index = queue.findIndex((item) => item.callId === callId);
    if (index < 0) return;
    queue.splice(index, 1);
    if (queue.length === 0) {
      height = MIN_HEIGHT;
      win?.hide();
      return;
    }
    height = MIN_HEIGHT;
    showCurrent();
  }

  return {
    enqueue(item) {
      if (queue.some((entry) => entry.callId === item.callId)) return;
      queue.push(item);
      ensureWindow();
      if (queue.length === 1) {
        showCurrent();
        return;
      }
      const head = current();
      if (ready && head) win?.webContents.send(APPROVAL_TOAST_CHANNELS.update, view(head));
    },
    dismiss(callId) {
      dismiss(callId);
    },
    dispose() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
      ready = false;
      queue.length = 0;
    },
  };
}
