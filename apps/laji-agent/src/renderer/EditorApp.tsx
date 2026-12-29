// Laji Editor window — Workbench full screen in a separate BrowserWindow.

import { useCallback, useEffect, useMemo, useReducer, useState } from "react";

import { WorkbenchHostProvider } from "@laji/workbench/host";
import { WorkbenchShell } from "@laji/workbench/WorkbenchShell";
import type { OpenDoc } from "@laji/workbench/types";

import type { DesktopEvent } from "../shared/desktop-messages";
import type { DesktopSettings } from "../shared/settings";
import { DEFAULT_SETTINGS, builtinSkinTheme, resolveTheme } from "../shared/settings";
import { applyTypography } from "./apply-typography";
import { invoke, onDesktopEvent, whenBridgeReady } from "./bridge";
import { EditorChatPanel } from "./components/EditorChatPanel";
import { I18nContext, makeI18n } from "./i18n";
import { pushNotification } from "./notify";
import { NotificationStack } from "./components/NotificationStack";
import { editorReducer, initialEditorState } from "./state/editor";
import { createAgentWorkbenchHost } from "./workbench-host";
import { spaceLabel } from "./workspace-label";
import { UiStyleProvider } from "@nerve-ext/webview/ui-style";

const DESKTOP_UI_STYLE = "laji" as const;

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
        if (ev.type === "openFile") dispatch({ type: "openFile", path: ev.path, line: ev.line, endLine: ev.endLine });
        if (ev.type === "settings") setSettings(ev.settings);
        if (ev.type === "systemTheme") setSystemDark(ev.dark);
      });
      dispatch({ type: "workspace", state: await invoke("workspace:state", {}) });
      setSettings(await invoke("settings:get", {}));
    })();
    return () => off();
  }, []);

  const theme =
    builtinSkinTheme(
      settings?.workbenchSkin ?? DEFAULT_SETTINGS.workbenchSkin,
      settings?.workbenchSkinAccent ?? DEFAULT_SETTINGS.workbenchSkinAccent,
    ) ??
    resolveTheme(settings?.theme ?? DEFAULT_SETTINGS.theme, systemDark);
  const workspace = state.workspace?.current ?? null;
  const resolvedSettings = settings ?? DEFAULT_SETTINGS;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 皮肤作用域：没有这个属性，whale-pond 的变量块在编辑器窗口里不会命中，
  // 工具窗/终端会停在 theme.css 的中性灰。
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.workbenchSkin = resolvedSettings.workbenchSkin;
    root.dataset.skinAccent = resolvedSettings.workbenchSkinAccent;
  }, [resolvedSettings.workbenchSkin, resolvedSettings.workbenchSkinAccent]);

  // 同上：编辑器窗口的标题栏 overlay 也在主进程，由渲染端回传生效主题。
  useEffect(() => {
    if (settings === null) return;
    void invoke("desktop:chromeTheme", { theme }).catch(() => {
      /* best effort */
    });
  }, [settings, theme]);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = DESKTOP_UI_STYLE;
  }, []);

  useEffect(() => {
    applyTypography(resolvedSettings);
  }, [
    resolvedSettings.uiFontSize,
    resolvedSettings.harnessFontSize,
    resolvedSettings.timelineMetaFontSize,
    resolvedSettings.editorFontSize,
    resolvedSettings.uiFont,
    resolvedSettings.monoFont,
  ]);

  useEffect(() => {
    document.documentElement.lang = resolvedSettings.locale;
  }, [resolvedSettings.locale]);

  const host = useMemo(() => createAgentWorkbenchHost(i18n), [i18n]);

  // 错误走右下角持久通知（与主窗口一致），不再用几秒就消失的 toast。
  const notify = useCallback((message: string) => pushNotification(message), []);

  const pickWorkspace = useCallback(async () => {
    const p = await invoke("workspace:pick", {});
    if (p) await invoke("workspace:open", { path: p });
  }, []);

  const focusAgent = useCallback(async () => {
    const root = workspace?.path;
    if (!root) {
      notify(i18n.t("home.noWorkspace"));
      return;
    }
    try {
      await invoke("agent:focus", { workspace: root });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    }
  }, [workspace?.path, notify, i18n]);

  const patchSettings = useCallback(async (patch: Partial<DesktopSettings>) => {
    try {
      const saved = await invoke("settings:set", { settings: { ...resolvedSettings, ...patch } });
      setSettings(saved);
    } catch {
      /* view pref persist is best-effort */
    }
  }, [resolvedSettings]);

  const chatPanel = workspace ? (
    <EditorChatPanel
      workspacePath={workspace.path}
      taskTitles={state.workspace?.session?.taskTitles}
      workspaceName={spaceLabel(i18n.t, workspace)}
      settings={resolvedSettings}
      onOpenFile={(path, line, endLine) => dispatch({ type: "openFile", path, line, endLine })}
      onError={notify}
      onOpenAgent={() => void focusAgent()}
      onPatchSettings={(patch) => void patchSettings(patch)}
    />
  ) : null;

  return (
    <I18nContext.Provider value={i18n}>
      <UiStyleProvider value={DESKTOP_UI_STYLE}>
      <div className="nd-editor-shell nd-root nd-ui-laji">
        <WorkbenchHostProvider host={host}>
          <WorkbenchShell
            title={i18n.t("editor.title")}
            workspacePath={workspace?.path ?? null}
            workspaceName={workspace ? spaceLabel(i18n.t, workspace) : null}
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
            onOpenAgent={() => void focusAgent()}
            onError={notify}
          />
          {state.toast && (
            <div className={`nd-toast nd-toast-${state.toast.level}`} role="status">
              {state.toast.message}
            </div>
          )}
          <NotificationStack />
        </WorkbenchHostProvider>
      </div>
      </UiStyleProvider>
    </I18nContext.Provider>
  );
}
