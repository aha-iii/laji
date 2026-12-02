import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { RunView } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import type { ModelInteractionsLoadResult } from "../model-interaction-log";
import type { MemoryView } from "../memory-view";
import { runHasContextDebug } from "../run-context-debug";
import { ContextPanel } from "./ContextPanel";
import { Icon } from "./Icon";
import { MemoryPanel } from "./MemoryPanel";
import { SessionInspectorPanel } from "./SessionInspectorPanel";

type DockPanel = "context" | "memory" | "session";

/** Window-right icon dock (fixed); panels open to the left. */
export function ChatFloatToolRail({
  run,
  inspectorRun = null,
  sessionRuns = [],
  sessionKey = null,
  sessionRootRunId = null,
  loadMemory,
  onOpenMemoryFile,
  loadModelInteractions,
  loadMemoryOps,
  onRequestHide,
}: {
  run: RunView | null;
  inspectorRun?: RunView | null;
  sessionRuns?: readonly RunView[];
  sessionKey?: string | null;
  sessionRootRunId?: string | null;
  loadMemory?: () => Promise<MemoryView>;
  onOpenMemoryFile?: (path: string) => void;
  loadModelInteractions?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<ModelInteractionsLoadResult>;
  loadMemoryOps?: (
    sessionRootRunId: string,
    runId: string,
  ) => Promise<import("@laji/client-core/shared/memory-ops-log").MemoryOpsLoadResult>;
  /** Desktop: ⋯ → hide rail (sets showFloatToolRail false; no on-screen affordance). */
  onRequestHide?: () => void;
}) {
  const t = useT();
  const panelId = useId();
  const hasContext = run != null && runHasContextDebug(run);
  const hasMemory = loadMemory != null;
  const sessionId = sessionRootRunId ?? sessionKey ?? run?.runId ?? null;
  const hasSession = sessionId != null;
  const [openPanel, setOpenPanel] = useState<DockPanel | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [memoryData, setMemoryData] = useState<MemoryView | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const [menuFixed, setMenuFixed] = useState<{ top: number; left: number } | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPortalRoot(document.querySelector<HTMLElement>(".nd-root") ?? document.body);
  }, []);

  const close = useCallback(() => setOpenPanel(null), []);

  const toggle = useCallback((panel: DockPanel) => {
    setMoreOpen(false);
    setOpenPanel((cur) => (cur === panel ? null : panel));
  }, []);

  const hideRail = useCallback(() => {
    setMoreOpen(false);
    setOpenPanel(null);
    onRequestHide?.();
  }, [onRequestHide]);

  useEffect(() => {
    if (!openPanel && !moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (openPanel) close();
        else setMoreOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close, openPanel, moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreBtnRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [moreOpen]);

  useLayoutEffect(() => {
    if (!moreOpen || !moreBtnRef.current) {
      setMenuFixed(null);
      return;
    }
    const rect = moreBtnRef.current.getBoundingClientRect();
    setMenuFixed({ top: rect.bottom, left: rect.left - 8 });
  }, [moreOpen]);

  useEffect(() => {
    setOpenPanel(null);
    setMoreOpen(false);
    setMemoryData(null);
    setMemoryError(null);
  }, [run?.runId, sessionKey]);

  useEffect(() => {
    if (openPanel !== "memory" || !loadMemory) return;
    let cancelled = false;
    setMemoryLoading(true);
    setMemoryError(null);
    void loadMemory()
      .then((view) => {
        if (!cancelled) setMemoryData(view);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setMemoryError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadMemory, openPanel]);

  useEffect(() => {
    const root = document.documentElement;
    if (openPanel === "session") {
      root.dataset.chatEdgeDockSession = "1";
    } else {
      delete root.dataset.chatEdgeDockSession;
    }
    return () => {
      delete root.dataset.chatEdgeDockSession;
    };
  }, [openPanel]);

  if (!hasContext && !hasMemory && !hasSession) return null;
  if (!portalRoot) return null;

  const panelTitle = openPanel === "memory" ? t("memory.panel.title") : t("context.debug.title");

  const ui = (
    <>
      {openPanel ? (
        <button
          type="button"
          className="chat-edge-dock-backdrop open"
          aria-label={t("context.debug.close")}
          onClick={close}
        />
      ) : null}
      <aside
        className={`chat-edge-dock${openPanel === "session" ? " chat-edge-dock--session-open" : ""}`}
        aria-label={t("floatToolRail.aria")}
      >
        <div className="chat-edge-dock-stack">
          {hasContext ? (
            <button
              type="button"
              className={`chat-edge-dock-btn${openPanel === "context" ? " active" : ""}`}
              aria-expanded={openPanel === "context"}
              aria-controls={panelId}
              title={t("context.debug.title")}
              onClick={() => toggle("context")}
            >
              <Icon name="layers" size={16} aria-hidden />
              <span className="chat-edge-dock-dot" aria-hidden />
            </button>
          ) : null}
          {hasMemory ? (
            <button
              type="button"
              className={`chat-edge-dock-btn${openPanel === "memory" ? " active" : ""}`}
              aria-expanded={openPanel === "memory"}
              aria-controls={panelId}
              title={t("memory.panel.title")}
              onClick={() => toggle("memory")}
            >
              <Icon name="history" size={16} aria-hidden />
            </button>
          ) : null}
          {hasSession ? (
            <button
              type="button"
              className={`chat-edge-dock-btn${openPanel === "session" ? " active" : ""}`}
              aria-expanded={openPanel === "session"}
              aria-controls={panelId}
              title={t("session.inspector.title")}
              onClick={() => toggle("session")}
            >
              <Icon name="message" size={16} aria-hidden />
            </button>
          ) : null}
          {onRequestHide ? (
            <button
              ref={moreBtnRef}
              type="button"
              className={`chat-edge-dock-btn${moreOpen ? " active" : ""}`}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title={t("floatToolRail.more")}
              onClick={(e) => {
                e.stopPropagation();
                setMoreOpen((v) => !v);
              }}
            >
              <Icon name="more" size={16} aria-hidden />
            </button>
          ) : null}
        </div>

        {moreOpen && menuFixed
          ? createPortal(
              <div
                ref={menuRef}
                className="chat-edge-dock-menu chat-edge-dock-menu--fixed"
                style={{ top: menuFixed.top, left: menuFixed.left }}
                role="menu"
              >
                <button
                  type="button"
                  className="chat-edge-dock-menu-item chat-edge-dock-menu-item--danger"
                  role="menuitem"
                  onClick={hideRail}
                >
                  {t("floatToolRail.hide")}
                </button>
              </div>,
              portalRoot,
            )
          : null}

        {openPanel === "session" && sessionId ? (
          <aside
            id={panelId}
            className="chat-edge-dock-panel open chat-edge-dock-panel--session"
            role="dialog"
            aria-label={t("session.inspector.title")}
            aria-modal
          >
            <SessionInspectorPanel
              run={inspectorRun ?? run}
              sessionId={sessionId}
              sessionRuns={sessionRuns}
              onClose={close}
              loadModelInteractions={loadModelInteractions}
              loadMemoryOps={loadMemoryOps}
            />
          </aside>
        ) : null}

        {openPanel === "context" || openPanel === "memory" ? (
          <aside
            id={panelId}
            className="chat-edge-dock-panel open"
            role="dialog"
            aria-label={panelTitle}
            aria-modal
          >
            <header className="chat-edge-dock-panel-head">
              <span className="chat-edge-dock-panel-title">{panelTitle}</span>
              <button
                type="button"
                className="chat-edge-dock-panel-close"
                aria-label={t("context.debug.close")}
                onClick={(e) => {
                  e.stopPropagation();
                  close();
                }}
              >
                ×
              </button>
            </header>
            {openPanel === "context" && run ? (
              <ContextPanel
                breakdown={run.contextBreakdown}
                queryRefined={run.queryRefined}
                lastCompaction={run.lastCompaction}
              />
            ) : null}
            {openPanel === "memory" ? (
              <MemoryPanel
                data={memoryData}
                loading={memoryLoading}
                error={memoryError}
                onOpenFile={onOpenMemoryFile}
              />
            ) : null}
          </aside>
        ) : null}
      </aside>
    </>
  );

  return createPortal(ui, portalRoot);
}
