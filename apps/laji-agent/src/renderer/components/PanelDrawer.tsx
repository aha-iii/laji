// Bottom drawer: the JetBrains-style "Git" tool window (log + commit), pinned to the
// bottom edge across the full window width. It pops up from the bottom and is pulled
// taller with the mouse — the 6px strip along its top edge owns both the drag and the
// double-click maximise gesture, and the height lives in desktop state so it survives
// tab switches. The chat column and the sidebar shorten by the drawer height
// (`--nd-drawer-h`), so the composer and the profile chip stay reachable above it.

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import {
  DRAWER_DEFAULT_HEIGHT_PX,
  DRAWER_MIN_HEIGHT_PX,
  capDrawerHeightPx,
  maximizedDrawerHeightPx,
} from "../panel-editor-layout";
import type { DrawerTab } from "../state/desktop";
import { ConflictTab } from "./ConflictTab";
import { CommitTab } from "./CommitTab";
import { GitLogTab } from "./GitLogTab";

interface Props {
  tab: DrawerTab;
  height: number;
  workspaceKey: string;
  onTab(tab: DrawerTab): void;
  onHeight(height: number): void;
  onClose(): void;
  onError(message: string): void;
  /** Success feedback for git mutations from the log context menu. */
  onNotify?(message: string): void;
}

type DrawerLabelKey = "panel.gitLog" | "panel.commit" | "panel.conflicts";

const DRAWER_TABS: Array<{ id: DrawerTab; labelKey: DrawerLabelKey; icon: IconName }> = [
  { id: "log", labelKey: "panel.gitLog", icon: "gitLogo" },
  { id: "commit", labelKey: "panel.commit", icon: "commitLogo" },
  { id: "conflicts", labelKey: "panel.conflicts", icon: "warning" },
];

/** Keyboard nudge per arrow press on the resize handle. */
const RESIZE_STEP_PX = 24;

export function PanelDrawer(props: Props) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const dragging = useRef(false);
  const origin = useRef({ y: 0, height: 0 });
  /** Height to come back to when the maximised drawer is un-maximised. */
  const restore = useRef<number | null>(null);

  const { onHeight } = props;
  // Read through a ref so the window listeners never need re-binding on every drag frame.
  const heightRef = useRef(props.height);
  heightRef.current = props.height;

  // The drawer is a fixed, full-window-width overlay, so the viewport is the clamp.
  const containerHeight = useCallback(() => window.innerHeight, []);

  // The activity strip (48px, z-index 100) is permanent chrome at the window's right
  // edge — docked panel or not — so the full-width drawer always insets itself by
  // exactly the strip's width. It still overlays the panel's bottom content, IDEA-style.
  const [rightInset, setRightInset] = useState(0);
  useEffect(() => {
    const strip = document.querySelector<HTMLElement>("main .nd-body > .nd-panel-strip");
    if (!strip) {
      setRightInset(0);
      return;
    }
    const update = () =>
      setRightInset(Math.max(0, Math.round(window.innerWidth - strip.getBoundingClientRect().left)));
    update();
    // The strip stays pinned to the window edge, but its left can shift while the
    // panel is drag-resized mid-frame or on window resize — track both.
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);

  // A height carried over from a taller window must not swallow the column.
  useEffect(() => {
    const clamped = capDrawerHeightPx(heightRef.current, containerHeight());
    if (clamped !== heightRef.current) onHeight(clamped);
  }, [containerHeight, onHeight]);

  useEffect(() => {
    const onResize = () => onHeight(capDrawerHeightPx(heightRef.current, containerHeight()));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [containerHeight, onHeight]);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    dragging.current = true;
    origin.current = { y: e.clientY, height: heightRef.current };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragging.current) return;
      // Dragging up (smaller clientY) makes the drawer taller.
      const next = origin.current.height + (origin.current.y - e.clientY);
      onHeight(capDrawerHeightPx(next, containerHeight()));
    };
    const onUp = () => {
      dragging.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [containerHeight, onHeight]);

  const onDoubleClick = useCallback(() => {
    const max = maximizedDrawerHeightPx(containerHeight());
    if (heightRef.current >= max - 4) {
      onHeight(capDrawerHeightPx(restore.current ?? DRAWER_DEFAULT_HEIGHT_PX, containerHeight()));
    } else {
      restore.current = heightRef.current;
      onHeight(max);
    }
  }, [containerHeight, onHeight]);

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.key === "ArrowUp" ? RESIZE_STEP_PX : e.key === "ArrowDown" ? -RESIZE_STEP_PX : 0;
      if (step === 0) return;
      e.preventDefault();
      onHeight(capDrawerHeightPx(heightRef.current + step, containerHeight()));
    },
    [containerHeight, onHeight],
  );

  return (
    <section
      className="nd-drawer"
      ref={ref}
      style={{ height: props.height, right: rightInset || undefined }}
      aria-label={t("panel.gitLog")}
    >
      <div
        className="nd-drawer-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("drawer.resize")}
        aria-valuenow={props.height}
        aria-valuemin={DRAWER_MIN_HEIGHT_PX}
        tabIndex={0}
        title={t("drawer.resize")}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
        onKeyDown={onResizeKeyDown}
      />
      <header className="nd-drawer-head">
        <div className="nd-drawer-tabs" role="tablist" aria-orientation="horizontal">
          {DRAWER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={props.tab === tab.id}
              className={`nd-drawer-tab${props.tab === tab.id ? " active" : ""}`}
              onClick={() => props.onTab(tab.id)}
            >
              <Icon name={tab.icon} size={14} />
              <span>{t(tab.labelKey)}</span>
            </button>
          ))}
        </div>
        <span className="nd-drawer-spacer" />
        <button
          type="button"
          className="nd-strip-btn nd-drawer-collapse"
          title={t("drawer.collapse")}
          aria-label={t("drawer.collapse")}
          onClick={props.onClose}
        >
          <Icon name="chevron" size={15} />
        </button>
      </header>
      <div className="nd-drawer-body">
        {props.tab === "log" ? (
          <GitLogTab
            workspaceKey={props.workspaceKey}
            onError={props.onError}
            onNotify={props.onNotify}
          />
        ) : props.tab === "conflicts" ? (
          <ConflictTab workspaceKey={props.workspaceKey} onError={props.onError} onNotify={props.onNotify} />
        ) : (
          <CommitTab
            workspaceKey={props.workspaceKey}
            onError={props.onError}
            onClose={props.onClose}
            onNotify={props.onNotify}
          />
        )}
      </div>
    </section>
  );
}
