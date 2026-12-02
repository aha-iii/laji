// Laji Editor layout: Explorer | Monaco | bottom panel (VS Code-style tabs) | optional right panel.

import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { AppLogo } from "@laji/ui/components/AppLogo";
import { Icon } from "@laji/ui/components/Icon";

import { FilesTab } from "./components/FilesTab";
import { OutputPanel } from "./components/OutputPanel";
import { ProblemsPanel } from "./components/ProblemsPanel";
import { ScmTab } from "./components/ScmTab";
import { TerminalPanel } from "./components/TerminalPanel";
import { TreeTab } from "./components/TreeTab";
import { useWorkbenchHost } from "./host";
import type { EditorContext } from "@laji/client-core/shared/model";

import type { OpenDoc } from "./types";

export type BottomPanelTab = "terminal" | "output" | "problems";
/** VS Code Activity Bar views (Primary Side Bar content). */
export type ActivityView = "explorer" | "search" | "scm";

const ACTIVITY_BAR_PX = 48;
const SIDEBAR_MIN_PX = 200;
const SIDEBAR_MAX_RATIO = 0.45;
const BOTTOM_PANEL_DEFAULT_PX = 240;

const ACTIVITY_ITEMS: { id: ActivityView; labelKey: "panel.tree" | "panel.search" | "scm.title"; icon: "file" | "search" | "git" }[] = [
  { id: "explorer", labelKey: "panel.tree", icon: "file" },
  { id: "search", labelKey: "panel.search", icon: "search" },
  { id: "scm", labelKey: "scm.title", icon: "git" },
];

export interface WorkbenchShellProps {
  title: string;
  workspacePath: string | null;
  workspaceName: string | null;
  theme: "light" | "dark";
  sidebarView: ActivityView;
  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  rightPanelOpen: boolean;
  /** Agent chat on the left (Cursor-style: chat left, doc preview center/right). */
  leftPanelOpen?: boolean;
  leftPanel?: ReactNode;
  scmChangeCount?: number;
  docs: OpenDoc[];
  activeDocId: string | null;
  tabCompletion?: boolean;
  rightPanel?: ReactNode;
  onSidebarView(view: ActivityView): void;
  onBottomPanelTab(tab: BottomPanelTab): void;
  onBottomPanelToggle(open?: boolean): void;
  onRightPanelToggle(open?: boolean): void;
  onLeftPanelToggle?(open?: boolean): void;
  onOpenFile(path: string): void;
  onActivateDoc(id: string): void;
  onCloseDoc(id: string): void;
  onPickWorkspace(): void;
  onOpenAgent(): void;
  onError(message: string): void;
  /** Push Monaco cursor/selection to the agent session (`editor:context`). */
  onEditorContext?(editor: EditorContext): void;
}

const BOTTOM_TABS: { id: BottomPanelTab; labelKey: "panel.problems" | "panel.output" | "panel.terminal"; icon: "warning" | "layers" | "terminal" }[] = [
  { id: "problems", labelKey: "panel.problems", icon: "warning" },
  { id: "output", labelKey: "panel.output", icon: "layers" },
  { id: "terminal", labelKey: "panel.terminal", icon: "terminal" },
];

export function WorkbenchShell(props: WorkbenchShellProps) {
  const { t } = useWorkbenchHost();
  const activeDoc = props.docs.find((d) => d.id === props.activeDocId) ?? null;
  const activePath = activeDoc && activeDoc.kind === "file" ? activeDoc.path : null;

  const sidebarRef = useRef<HTMLElement>(null);
  const draggingSidebar = useRef(false);
  const draggingBottom = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(null);
  const [bottomPanelHeight, setBottomPanelHeight] = useState(BOTTOM_PANEL_DEFAULT_PX);

  const onSidebarResizeDown = useCallback((e: React.PointerEvent) => {
    draggingSidebar.current = true;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const onBottomResizeDown = useCallback((e: React.PointerEvent) => {
    draggingBottom.current = true;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (draggingSidebar.current && sidebarRef.current) {
        const width = Math.min(
          window.innerWidth * SIDEBAR_MAX_RATIO,
          Math.max(SIDEBAR_MIN_PX, e.clientX - ACTIVITY_BAR_PX),
        );
        setSidebarWidth(Math.round(width));
      }
      if (draggingBottom.current) {
        const height = Math.min(
          window.innerHeight * 0.55,
          Math.max(120, window.innerHeight - e.clientY - 28),
        );
        setBottomPanelHeight(Math.round(height));
      }
    };
    const onUp = () => {
      draggingSidebar.current = false;
      draggingBottom.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  const selectBottomTab = (tab: BottomPanelTab) => {
    if (props.bottomPanelTab === tab && props.bottomPanelOpen) {
      props.onBottomPanelToggle(false);
      return;
    }
    props.onBottomPanelTab(tab);
    if (!props.bottomPanelOpen) props.onBottomPanelToggle(true);
  };

  const toggleBottomPanel = () => props.onBottomPanelToggle();

  const sidebarTitle =
    props.sidebarView === "explorer"
      ? t("panel.tree")
      : props.sidebarView === "search"
        ? t("panel.search")
        : t("scm.title");

  return (
    <div className="ed-root">
      <nav className="ed-activity-bar" aria-label={t("activityBar.aria")}>
        {props.leftPanel && props.onLeftPanelToggle ? (
          <button
            type="button"
            className={`ed-activity-btn ed-activity-brand ${props.leftPanelOpen ? "active" : ""}`}
            title={props.leftPanelOpen ? t("panel.chat.hide") : t("panel.chat.show")}
            aria-current={props.leftPanelOpen ? "page" : undefined}
            onClick={() => props.onLeftPanelToggle!()}
          >
            <AppLogo size={22} />
          </button>
        ) : props.rightPanel ? (
          <button
            type="button"
            className={`ed-activity-btn ed-activity-brand ${props.rightPanelOpen ? "active" : ""}`}
            title={props.rightPanelOpen ? t("panel.chat.hide") : t("panel.chat.show")}
            aria-current={props.rightPanelOpen ? "page" : undefined}
            onClick={() => props.onRightPanelToggle()}
          >
            <AppLogo size={22} />
          </button>
        ) : null}
        {ACTIVITY_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`ed-activity-btn ${props.sidebarView === item.id ? "active" : ""}`}
            title={t(item.labelKey)}
            aria-current={props.sidebarView === item.id ? "page" : undefined}
            onClick={() => props.onSidebarView(item.id)}
          >
            <Icon name={item.icon} size={22} />
            {item.id === "scm" && (props.scmChangeCount ?? 0) > 0 && (
              <span className="ed-activity-badge">{props.scmChangeCount}</span>
            )}
          </button>
        ))}
      </nav>

      <aside
        ref={sidebarRef}
        className="ed-sidebar"
        style={sidebarWidth !== null ? { width: sidebarWidth } : undefined}
      >
        <div className="ed-sidebar-head">
          <span className="ed-brand">{sidebarTitle}</span>
          <button type="button" className="icon-btn" title={t("cmd.openAgent")} onClick={props.onOpenAgent}>
            <Icon name="share" size={13} />
          </button>
        </div>
        {props.workspacePath ? (
          <>
            {props.sidebarView === "explorer" && (
              <TreeTab
                workspaceKey={props.workspacePath}
                activePath={activePath}
                onOpenFile={props.onOpenFile}
                onAttach={() => {}}
                onError={props.onError}
              />
            )}
            {props.sidebarView === "search" && (
              <div className="ed-sidebar-placeholder">
                <p className="muted">{t("panel.search.empty")}</p>
              </div>
            )}
            {props.sidebarView === "scm" && (
              <ScmTab workspaceKey={props.workspacePath} onOpenFile={props.onOpenFile} onError={props.onError} />
            )}
          </>
        ) : (
          <div className="ed-empty">
            <p className="muted">{t("home.noWorkspace")}</p>
            <button type="button" className="ant-btn ant-btn-primary" onClick={props.onPickWorkspace}>
              {t("home.selectWorkspace")}
            </button>
          </div>
        )}
        <div
          className="ed-sidebar-resizer"
          onPointerDown={onSidebarResizeDown}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("panel.tree")}
        />
      </aside>

      <main className="ed-main">
        <div className="ed-topbar">
          <span className="ed-topbar-title">{props.workspaceName ?? props.title}</span>
          {props.workspacePath && (
            <span className="muted ed-topbar-path" title={props.workspacePath}>
              {props.workspacePath}
            </span>
          )}
          <span className="spacer" />
          {props.rightPanel && (
            <button
              type="button"
              className={`icon-btn ${props.rightPanelOpen ? "active" : ""}`}
              title={props.rightPanelOpen ? t("panel.chat.hide") : t("panel.chat.show")}
              onClick={() => props.onRightPanelToggle()}
            >
              <Icon name="sparkles" size={14} />
            </button>
          )}
          <button type="button" className="icon-btn" title={t("cmd.openAgent")} onClick={props.onOpenAgent}>
            <Icon name="enter" size={13} />
          </button>
        </div>

        <div
          className={`ed-main-row${
            props.leftPanelOpen && props.leftPanel
              ? " with-left-panel"
              : props.rightPanelOpen && props.rightPanel
                ? " with-right-panel"
                : ""
          }`}
        >
          {props.leftPanelOpen && props.leftPanel ? (
            <aside className="ed-left-panel ed-agent-panel" aria-label={t("panel.chat")}>
              {props.leftPanel}
            </aside>
          ) : null}
          <div className="ed-center-column">
            <div className="ed-body">
              <div className={`ed-editor ${props.bottomPanelOpen ? "with-bottom-panel" : ""}`}>
                <FilesTab
                  docs={props.docs}
                  activeDocId={props.activeDocId}
                  theme={props.theme}
                  tabCompletion={props.tabCompletion ?? false}
                  onEditorContext={props.onEditorContext ?? (() => {})}
                  onActivate={props.onActivateDoc}
                  onClose={props.onCloseDoc}
                  onError={props.onError}
                  emptyClassName="ed-empty-editor"
                />
              </div>

              <div className={`ed-bottom-panel ${props.bottomPanelOpen ? "open" : ""}`}>
                <div className="nd-panel-tabs ed-panel-tabs">
                  {BOTTOM_TABS.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className={`nd-tab ${props.bottomPanelOpen && props.bottomPanelTab === tab.id ? "active" : ""}`}
                      onClick={() => selectBottomTab(tab.id)}
                    >
                      <Icon name={tab.icon} size={12} />
                      {t(tab.labelKey)}
                    </button>
                  ))}
                  <span className="spacer" />
                  <button
                    type="button"
                    className="icon-btn ed-panel-toggle"
                    title={props.bottomPanelOpen ? t("panel.collapse") : t("panel.expand")}
                    onClick={toggleBottomPanel}
                  >
                    <Icon name="chevron" size={12} className={props.bottomPanelOpen ? "chev-up" : ""} />
                  </button>
                </div>
                {props.bottomPanelOpen && props.workspacePath && (
                  <>
                    <div
                      className="ed-bottom-resizer"
                      onPointerDown={onBottomResizeDown}
                      role="separator"
                      aria-orientation="horizontal"
                    />
                    <div className="ed-bottom-body" style={{ height: bottomPanelHeight }}>
                      {props.bottomPanelTab === "terminal" && (
                        <TerminalPanel theme={props.theme} workspaceKey={props.workspacePath} />
                      )}
                      {props.bottomPanelTab === "output" && <OutputPanel />}
                      {props.bottomPanelTab === "problems" && <ProblemsPanel />}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {props.rightPanelOpen && props.rightPanel && (
            <aside className="ed-right-panel ed-agent-panel" aria-label={t("panel.chat")}>
              {props.rightPanel}
            </aside>
          )}
        </div>
      </main>
    </div>
  );
}
