// The notifications centre floating in its own window, IDEA's View Mode → Window.
//
// It reuses `<NotificationCenter />` as-is, so the popup and the right panel can
// never disagree: one store, one set of chips, one ⋮ menu. A title strip above the
// centre is the window's own chrome — it drags, and it carries the − □ ✕ trio the
// way an IDEA tool window does: minimise folds the window down to that strip,
// maximise fills the viewport, close puts it away (the history stays put).
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { NotificationCenter } from "./NotificationCenter";
import {
  closeNotificationsWindow,
  moveNotificationsWindow,
  useNotifyWindow,
} from "../notifyWindow";

const WIDTH = 396;
const MARGIN = 16;

/**
 * 窗口顶部的原生窗控条（hidden 标题栏 + titleBarOverlay）不归我们画，
 * 浮窗一旦压到那里，标题条和 − □ ✕ 就被系统那三个钮盖住，按住还会把主窗口拖走。
 * 所以可用的 y 从应用自己的标题行下方算起。
 */
function topInset(): number {
  const chrome = document.querySelector(".nd-app-chrome");
  const bottom = chrome === null ? 0 : chrome.getBoundingClientRect().bottom;
  return Math.max(MARGIN, Math.round(bottom) + 6);
}

type Box = { x: number; y: number; w: number; h: number };

function defaultSize() {
  return {
    x: 0,
    y: Math.max(72, topInset()),
    w: WIDTH,
    h: Math.min(520, Math.round(window.innerHeight * 0.74)),
  };
}

/** Keep the whole window on screen, whatever it was dragged or resized to. */
function clamp(box: Box): Box {
  const top = topInset();
  return {
    x: Math.min(Math.max(MARGIN, box.x), Math.max(MARGIN, window.innerWidth - box.w - MARGIN)),
    y: Math.min(Math.max(top, box.y), Math.max(top, window.innerHeight - box.h - MARGIN)),
    w: box.w,
    h: box.h,
  };
}

/** Maximised = the viewport minus the caption strip and the same margin the restored window honours. */
function fullBox(): Box {
  const top = topInset();
  return {
    x: MARGIN,
    y: top,
    w: Math.max(320, window.innerWidth - MARGIN * 2),
    h: Math.max(200, window.innerHeight - top - MARGIN),
  };
}

/** Prefer the space left of the side panel, so opening the window does not cover it. */
function defaultX(w: number): number {
  const panel = document.querySelector(".nd-panel");
  const left = panel === null ? null : panel.getBoundingClientRect().left;
  if (left !== null && left - w - MARGIN >= MARGIN) return left - w - MARGIN;
  return window.innerWidth - w - 24;
}

export function NotificationWindow() {
  const t = useT();
  const win = useNotifyWindow();
  const frame = useRef<HTMLDivElement>(null);
  const grab = useRef<{ dx: number; dy: number } | null>(null);
  const dragPos = useRef<{ x: number; y: number } | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  /** 还原时回到的左上角（尺寸回到默认值，这个窗没有手拖缩放）。 */
  const beforeMax = useRef<{ x: number; y: number } | null>(null);
  const [, retick] = useState(0);

  useEffect(() => {
    if (!win.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // An open ⋮ menu owns the first Escape; the menu closes itself.
      if (document.querySelector(".nd-context-menu") !== null) return;
      closeNotificationsWindow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [win.open]);

  // Maximised has to follow the viewport; a resized app would otherwise leave it off-screen.
  useEffect(() => {
    if (!maximized) return;
    const onResize = () => retick((v) => v + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [maximized]);

  /** Algebra：窗口首次出现时的 x，一旦定下就不因侧栏开关而挪窝。 */
  const originX = useRef<number | null>(null);

  // Reopening starts from a clean chrome state rather than the last session's fold.
  useEffect(() => {
    if (win.open) {
      if (originX.current === null) originX.current = defaultX(WIDTH);
      return;
    }
    setCollapsed(false);
    setMaximized(false);
    beforeMax.current = null;
    originX.current = null;
  }, [win.open]);

  if (!win.open) return null;

  const natural = defaultSize();
  const box: Box = maximized
    ? fullBox()
    : clamp({
        x: dragPos.current?.x ?? win.x ?? originX.current ?? defaultX(natural.w),
        y: dragPos.current?.y ?? win.y ?? natural.y,
        w: natural.w,
        h: natural.h,
      });

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // Only the title strip drags, never a button in it.
    if (target.closest(".nd-nfw-title") === null || target.closest("button") !== null) return;
    let from = box;
    if (maximized) {
      // 放大态按住标题条 = 还原并接着拖（Windows 的习惯），否则「没法拖动」。
      const back = beforeMax.current;
      beforeMax.current = null;
      const natural = defaultSize();
      from = clamp({ x: back?.x ?? natural.x, y: back?.y ?? natural.y, w: natural.w, h: natural.h });
      dragPos.current = { x: from.x, y: from.y };
      setMaximized(false);
      const current = frame.current;
      if (current !== null) {
        current.style.left = `${from.x}px`;
        current.style.top = `${from.y}px`;
        current.style.width = `${from.w}px`;
        current.style.height = `${from.h}px`;
      }
    }
    grab.current = { dx: e.clientX - from.x, dy: e.clientY - from.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = grab.current;
    if (g === null) return;
    const r = frame.current?.getBoundingClientRect();
    const next = clamp({
      x: e.clientX - g.dx,
      y: e.clientY - g.dy,
      w: r?.width ?? box.w,
      h: r?.height ?? box.h,
    });
    const current = frame.current;
    if (current !== null) {
      current.style.left = `${next.x}px`;
      current.style.top = `${next.y}px`;
    }
    dragPos.current = { x: next.x, y: next.y };
  };

  const release = () => {
    if (grab.current === null) return;
    grab.current = null;
    if (dragPos.current !== null) moveNotificationsWindow(dragPos.current.x, dragPos.current.y);
  };

  const toggleMaximize = () => {
    if (maximized) {
      const back = beforeMax.current;
      beforeMax.current = null;
      setMaximized(false);
      if (back !== null) {
        dragPos.current = { x: back.x, y: back.y };
        moveNotificationsWindow(back.x, back.y);
      }
      return;
    }
    beforeMax.current = { x: box.x, y: box.y };
    setMaximized(true);
  };

  return createPortal(
    <div
      ref={frame}
      className={`nd-nfw${maximized ? " is-max" : ""}${collapsed ? " is-collapsed" : ""}`}
      style={{
        left: box.x,
        top: box.y,
        width: box.w,
        height: collapsed ? undefined : box.h,
      }}
      onPointerDown={startDrag}
      onPointerMove={drag}
      onPointerUp={release}
      onPointerCancel={release}
    >
      <div className="nd-nfw-title">
        <span className="nd-nfw-title-text">{t("notif.windowTitle")}</span>
        <div className="nd-nfw-btns">
          <button
            type="button"
            className="nd-nfw-btn"
            aria-label={collapsed ? t("notif.expandWindow") : t("notif.minimize")}
            title={collapsed ? t("notif.expandWindow") : t("notif.minimize")}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            <Icon name={collapsed ? "plus" : "minus"} size={14} />
          </button>
          <button
            type="button"
            className="nd-nfw-btn"
            aria-label={maximized ? t("notif.restoreDown") : t("notif.maximize")}
            title={maximized ? t("notif.restoreDown") : t("notif.maximize")}
            onClick={toggleMaximize}
          >
            <Icon name={maximized ? "restore" : "maximize"} size={13} />
          </button>
          <button
            type="button"
            className="nd-nfw-btn nd-nfw-close"
            aria-label={t("notif.closeWindow")}
            title={t("notif.closeWindow")}
            onClick={closeNotificationsWindow}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>
      {collapsed ? null : <NotificationCenter floating />}
    </div>,
    document.body,
  );
}
