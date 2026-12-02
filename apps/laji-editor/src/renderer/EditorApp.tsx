// Laji Editor — Workbench + built-in Agent chat (right panel).

import { useCallback, useEffect, useMemo, useReducer, useState } from "react";

import { WorkbenchHostProvider } from "@laji/workbench/host";
import type { WorkbenchHost } from "@laji/workbench/host";
import { WorkbenchShell } from "@laji/workbench/WorkbenchShell";
import type { OpenDoc } from "@laji/workbench/types";

import type { EditorContext } from "@laji/client-core/shared/model";

import type { DesktopEvent, DesktopSettings } from "../shared/desktop-messages";
import { DEFAULT_SETTINGS, resolveTheme } from "../shared/settings";
import { invoke, onDesktopEvent, whenBridgeReady } from "./bridge";
import { EditorChatPanel } from "./components/EditorChatPanel";
import { I18nContext, makeI18n } from "./i18n";
import { editorReducer, initialEditorState } from "./state/editor";

function initialSystemDark(): boolean {
  if (typeof matchMedia !== "function") return false;
  return matchMedia("(prefers-color-scheme: dark)").matches;
}

export function EditorApp() {
  const [state, dispatch] = useReducer(editorReducer, initialEditorState);
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [systemDark, setSystemDark] = useState(initialSystemDark);
  const i18n = useMemo(() => makeI18n(settings?.locale ?? "zh-CN"), [settings?.locale]);

  useEffect(() => {
    let off = () => {};
    void (async () => {
      const b = await whenBridgeReady();
      document.documentElement.dataset.platform = b.platform;
      off = onDesktopEvent((ev: DesktopEvent) => {
        if (ev.type === "workspace") dispatch({ type: "workspace", state: ev.state });
        if (ev.type === "openFile") dispatch({ type: "openFile", path: ev.path, line: ev.line });
        if (ev.type === "settings") setSettings(ev.settings);
        if (ev.type === "systemTheme") setSystemDark(ev.dark);
      });
      dispatch({ type: "workspace", state: await invoke("workspace:state", {}) });
      setSettings(await invoke("settings:get", {}));
    })();
    return () => off();
  }, []);

  const theme = resolveTheme(settings?.theme ?? DEFAULT_SETTINGS.theme, systemDark);
  const workspace = state.workspace?.current ?? null;
  const resolvedSettings = settings ?? DEFAULT_SETTINGS;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = "cortex";
  }, []);

  const host: WorkbenchHost = useMemo(
    () => ({
      invoke: (method, params) => invoke(method as never, params as never) as Promise<unknown>,
      onDesktopEvent: (handler) =>
        onDesktopEvent((ev) => {
          if (ev.type === "terminal:data" || ev.type === "terminal:exit") handler(ev);
        }),
      t: (key, params) => i18n.t(key as never, params),
    }),
    [i18n],
  );

  const notify = useCallback((message: string) => dispatch({ type: "toast", level: "error", message }), []);

  const pushEditorContext = useCallback((editor: EditorContext) => {
    void invoke("editor:context", { editor });
  }, []);

  const pickWorkspace = useCallback(async () => {
    const p = await invoke("workspace:pick", {});
    if (p) await invoke("workspace:open", { path: p });
  }, []);

  const showAgentChat = useCallback(() => {
    dispatch({ type: "toggleRightPanel", open: true });
  }, []);

  const chatPanel = workspace ? (
    <EditorChatPanel
      workspacePath={workspace.path}
      workspaceName={workspace.name}
      settings={resolvedSettings}
      onOpenFile={(path) => dispatch({ type: "openFile", path })}
      onError={notify}
      onOpenAgent={showAgentChat}
    />
  ) : null;

  return (
    <I18nContext.Provider value={i18n}>
      <div className="nd-editor-shell nd-ui-laji">
        <WorkbenchHostProvider host={host}>
          <WorkbenchShell
            title={i18n.t("editor.title")}
            workspacePath={workspace?.path ?? null}
            workspaceName={workspace?.name ?? null}
            theme={theme}
            sidebarView={state.sidebarView}
            bottomPanelOpen={state.bottomPanelOpen}
            bottomPanelTab={state.bottomPanelTab}
            rightPanelOpen={state.rightPanelOpen}
            leftPanelOpen={state.leftPanelOpen}
            leftPanel={chatPanel}
            onSidebarView={(view) => dispatch({ type: "setSidebarView", view })}
            docs={state.docs as OpenDoc[]}
            activeDocId={state.activeDocId}
            tabCompletion={resolvedSettings.tabCompletion}
            onBottomPanelTab={(tab) => dispatch({ type: "setBottomPanelTab", tab })}
            onBottomPanelToggle={(open) => dispatch({ type: "toggleBottomPanel", open })}
            onRightPanelToggle={(open) => dispatch({ type: "toggleRightPanel", open })}
            onLeftPanelToggle={(open) => dispatch({ type: "toggleLeftPanel", open })}
            onOpenFile={(path) => dispatch({ type: "openFile", path })}
            onActivateDoc={(id) => dispatch({ type: "activateDoc", id })}
            onCloseDoc={(id) => dispatch({ type: "closeDoc", id })}
            onPickWorkspace={() => void pickWorkspace()}
            onOpenAgent={showAgentChat}
            onError={notify}
            onEditorContext={pushEditorContext}
          />
          {state.toast && (
            <div className={`nd-toast nd-toast-${state.toast.level}`} role="status">
              {state.toast.message}
            </div>
          )}
        </WorkbenchHostProvider>
      </div>
    </I18nContext.Provider>
  );
}
