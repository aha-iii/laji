// Desktop shell: sidebar + (home | chat | settings) + optional right panel, with
// the global keyboard map. Session state comes from the main process over the
// upstream host-message protocol, so the chat itself is the extension's UI.

import { Profiler, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { setFileCommentsScope } from "@nerve-ext/webview/file-comments";
import { setQuoteScope } from "@nerve-ext/webview/quote-selection";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";
import type { ApprovalChoice, PlanChoice, SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, PlanDecision, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState, pendingPlans } from "@laji/client-core/shared/reducer";
import { resolveModelSelection } from "@laji/client-core/shared/models";
import { parsePlanTitle } from "@nerve-ext/webview/run-activity";
import { runsInSessionChain } from "@nerve-ext/webview/run-context-debug";
import { mergeGlobalAttention } from "@nerve-ext/webview/attention-merge";
import type { RunArtifact } from "@nerve-ext/webview/run-artifacts";
import type { OpenPlanPayload } from "@nerve-ext/webview/components/PlanCard";
import {
  ArtifactPreviewDialog,
  type ArtifactPreviewTarget,
  type ArtifactTextPreview,
} from "@nerve-ext/webview/components/ArtifactPreviewDialog";
import type { PickedFile } from "@nerve-ext/webview/state";
import { initialState as chatInitial } from "@nerve-ext/webview/state";
import type { ComposerSkillOption, ComposerConnectorOption } from "@nerve-ext/webview/components/Composer";
import { ComposerHiddenContext } from "@nerve-ext/webview/components/composerPrefs";
import {
  readComposerAttachments,
  readComposerDraft,
  workspaceDraftScope,
  writeComposerAttachments,
  writeComposerDraft,
} from "@nerve-ext/webview/composer-drafts";
import type { ComposerExpertOption } from "@laji/client-core/shared/model";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";
import { isImagePath } from "@laji/client-core/shared/prompt";

import type { RunListEntry } from "../shared/run-list";
import { prototypePreviewUrl } from "../shared/prototype-preview-path";
import { studioMediaUrl } from "../shared/studio-media-path";
import {
  buildWorkspaceTaskTree,
  isSidebarDraftRunId,
  makeSidebarDraftEntry,
  runsVisibleInWorkspaceSidebar,
  sessionTaskRuns,
  sameWorkspace,
  workspaceKey,
} from "../shared/run-list";
import { isSessionDraft, sessionPane, sidebarActiveId } from "../shared/session-view";
import { composerToolSelection } from "../shared/state";
import type { DesktopSettings } from "../shared/settings";
import type { TopbarButtonId } from "../shared/settings";
import { CURSOR_SKIN_ENABLED, builtinSkinTheme, chatUiFromSettings, composerUiFromSettings, nextBackgroundInRotation, resolveTheme } from "../shared/settings";
import { applyTypography } from "./apply-typography";
import { invoke, onDesktopEvent, onHostMessage, post, whenBridgeReady } from "./bridge";
import { applySkinPackCss, listWallpapers, loadSkinBackground, loadSkinPacks, loadWallpaper, packThemeFor, useSkinPacks, wallpaperTopTint } from "./skin-packs-client";
import { rememberAppInfo, resolveRendererDevMode } from "./dev-mode";
// TEMPORARY perf probe — remove with docs/流式渲染丝滑化-改动与性能基线埋点.md's checklist.
import { installPerfProbe, probeCommit, probeHostMessage, probeTimelineSize } from "./perf-probe";
import { ChatView } from "./components/ChatView";
import { sessionViewFor, sidebarFor, skinHostsHomeInSession } from "./session-skins";
import { reloadVisualPlugins, WEB_EXT_STATUS_EVENT } from "./visual-plugins";
import { TtyFloatRail } from "./components/terminal/TtyFloatRail";
import { FloatRail } from "./components/FloatRail";
import { ndRailStore } from "./components/rail-store";
import { ModelUnresolvedDialog } from "./components/ModelUnresolvedDialog";
import { useSendGate } from "./hooks/useSendGate";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { CheckUpdateDialog } from "./components/CheckUpdateDialog";
import { WebPreviewDialog } from "./components/WebPreviewDialog";
import { ContactUsDialog } from "./components/ContactUsDialog";
import { KeyboardShortcutsDialog } from "./components/KeyboardShortcutsDialog";
import type { PaletteCommand } from "./components/CommandPalette";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectorsView } from "./components/ConnectorsView";
import { ExpertsView } from "./components/ExpertsView";
import { SkillsView } from "./components/SkillsView";
import {
  resolveScheduledJobModelId,
  resolveScheduledJobWorkspacePath,
  scheduledJobPrompt,
  scheduledJobSendOptions,
} from "./automation/automation-model";
import { AutomatedTasksView } from "./components/AutomatedTasksView";
import { WorkshopView } from "./components/WorkshopView";
import { InstallJobOverlays } from "./components/InstallJobOverlays";
import { PluginCenter } from "./components/PluginCenter";
import { openPluginEntry } from "./plugin-entries";
import { publishPluginEvent } from "./plugin-events";
import { FilePicker } from "./components/FilePicker";
import { HomeView } from "./components/HomeView";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ComposerFoldersProvider, type ComposerFoldersValue } from "@laji/ui/composer-folders";

const EMPTY_DIRS: readonly string[] = [];
import { InlineEditDialog } from "./components/InlineEditDialog";
import { FindBar } from "./components/FindBar";
import { TaskRenameDialog } from "./components/TaskRenameDialog";
import { PanelDrawer } from "./components/PanelDrawer";
import { TaskDock } from "./components/TaskDock";
import { NotificationStack } from "./components/NotificationStack";
import { NotificationWindow } from "./components/NotificationWindow";
import { pushNotice, pushNotification, seedDemo, unreadCount, useNoticeHistory } from "./notify";
import { ANNOUNCEMENT_POLL_MS, pullAnnouncements } from "./announcements";
import { useNotifyWindow } from "./notifyWindow";
import { PanelStrip } from "./components/PanelStrip";
import { PanelView } from "./components/PanelView";
import { GlobalDiffDialog } from "./components/DiffFileDialog";
import { GlobalRunReviewDialog } from "./components/RunReviewDialog";
import { GlobalConfirmDialog } from "./components/GlobalConfirmDialog";
import { openGlobalRunReview, runReviewFromDiff } from "./components/runReviewDialogBus";
import { confirmDialog } from "./components/confirmBus";
import { newUserModelFromPreset, providerKeyId } from "../shared/user-models";
import { catalogModelForProfile, PROFILE_MODEL_ID_PREFIX, withCatalogModels } from "./catalog-models";
import { mcpTrustRule } from "@laji/client-core/shared/args";
import { registerMcpTrustHandler } from "@laji/ui/mcp-trust-bus";
import type { McpTrustPrompt } from "@laji/ui/mcp-trust-bus";
import { requestRunLocate } from "@laji/ui/run-locate-bus";
import { GlobalFilePathMenu } from "@laji/ui/components/FilePathMenuBus";
import { ApprovalDock } from "@laji/ui/components/ApprovalDock";
import type { AttentionItem } from "@laji/ui/components/ApprovalDock";
import { SKIN_PACKAGES } from "@laji/ui/skins";
import { SettingsDialog } from "./components/SettingsDialog";
import {
  DesktopPermissionsModal,
  type DesktopPermissionsView,
} from "./components/DesktopPermissionsCard";
import { SkinQuickPopover } from "./components/SkinQuickPopover";
import { AppearanceQuickPopover } from "./components/AppearanceQuickPopover";
import { PetLayer } from "./components/PetLayer";
import { WallpaperVideo } from "./components/WallpaperVideo";
import { AfterglowScene } from "./components/AfterglowScene";
import { SkinMascotsLayer } from "./components/SkinMascots";
import { AppChrome } from "./components/AppChrome";
import { Sidebar } from "./components/Sidebar";
import { SidebarResizer } from "./components/SidebarResizer";
import { Launchpad, clientsFromCards } from "./components/Launchpad";
import type { LaunchpadClient } from "./components/Launchpad";
import { isStudioBoundPath, studioBoundPaths, subscribeBinding } from "./studio/binding";
import { useEditorWindows } from "./hooks/useEditorWindows";
import { UsageView } from "./components/UsageView";
import { makeWebviewI18n, resolveWebviewLocale, WebviewI18nProvider } from "@nerve-ext/webview/i18n";
import { MarkdownRendererProvider } from "@laji/ui/markdown-provider";
import { usePreciseDragSelect } from "@laji/ui/hooks/usePreciseDragSelect";
import { setExpertDisplayNames } from "@laji/ui/subagent-expert-mark";
import { I18nContext, makeI18n } from "./i18n";
import { desktopReducer, initialDesktopState, makeDraftId, planDocId } from "./state/desktop";
import { savePasteAttachments } from "./paste-attach";
import { loadAttachmentPreview } from "./attachment-preview";
import { setStudioAttacher, setStudioDispatcher } from "./studio-bridge";
import { UiStyleProvider } from "@nerve-ext/webview/ui-style";
const TOAST_MS = 4_000;
const DESKTOP_UI_STYLE = "laji" as const;

/** 无壁纸时原生 caption 跟随会话画布的实算底色（laji canvas = fg 1.5% 混 --nv-bg），
 *  否则暗色下原生条 #181818 和主区出现两截色。取不到元素/解析失败返回 null。
 *  画布被皮肤设成 transparent 时（whale-pond 把结构容器全透明、让插件海景透上来）
 *  算出来的是 rgba(0,0,0,0)：拿它当 #000000 上报，原生 caption 条会变成一块纯黑，
 *  比不染还突兀，而且压过主进程里皮肤声明的色。透明一律当「读不到」。 */
function canvasChromeColor(): string | null {
  const el = document.querySelector<HTMLElement>(".nd-conversation-scroll");
  if (!el) return null;
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?/.exec(getComputedStyle(el).backgroundColor);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (!(alpha > 0.05)) return null;
  const hex = (v: string) => Number(v).toString(16).padStart(2, "0");
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}

export function App() {
  usePreciseDragSelect();
  const [state, dispatch] = useReducer(desktopReducer, initialDesktopState);
  const [dismissConfirm, setDismissConfirm] = useState<RunListEntry | null>(null);
  /** 活动栏末尾插头按钮开合的插件工具条（浮层，不参与布局）。 */
  const [pluginTrayOpen, setPluginTrayOpen] = useState(false);
  const [dismissBusy, setDismissBusy] = useState(false);
  const [pickedFile, setPickedFile] = useState<PickedFile | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [composerSkills, setComposerSkills] = useState<ComposerSkillOption[]>([]);
  const [composerConnectors, setComposerConnectors] = useState<ComposerConnectorOption[]>([]);
  const [composerExperts, setComposerExperts] = useState<ComposerExpertOption[]>([]);
  const [composerMarketExperts, setComposerMarketExperts] = useState<
    { id: string; name: string; description: string }[]
  >([]);
  const [inlineEditOpen, setInlineEditOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [checkUpdateOpen, setCheckUpdateOpen] = useState(false);
  const [keybindingsOpen, setKeybindingsOpen] = useState(false);
  /** 右缘工具条上的「插件中心」：装了什么、开了没，一屏看完并就地开关。 */
  /** 顶栏右端「皮肤」快切弹层：与设置 · 皮肤共用 saveAppearance 链路。 */
  const [skinPopOpen, setSkinPopOpen] = useState(false);
  /** 顶栏右端「外观」快切弹层（字号/字重/指针）：与皮肤弹层互斥。 */
  const [appearPopOpen, setAppearPopOpen] = useState(false);
  // 页面内查找条（Ctrl+F）。存打开次数而不是布尔：每次按 Ctrl+F 递增并作为
  // FindBar 的 key —— 已打开时再按一次 = 重挂载 = 重新聚焦输入框（浏览器行为）。
  const [findOpenNonce, setFindOpenNonce] = useState(0);
  const [devMode, setDevMode] = useState(() => import.meta.env.DEV);
  /** Help → 检查更新 的「当前版本」：来自 app:info，未知时菜单与弹窗都不编造版本号。 */
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const pickSeq = useRef(0);
  const prevSessionViewRef = useRef(state.sessionView);
  const [settingsReady, setSettingsReady] = useState(false);
  const [topbarRename, setTopbarRename] = useState<{ run: RunListEntry; initialTitle: string } | null>(null);
  const [topbarRenameBusy, setTopbarRenameBusy] = useState(false);
  /**
   * 用户关掉侧栏那条更新卡片的 key：有版本号时按版本，失败态按「第几次失败」——
   * 失败态没有 version，重试再失败必须能再冒出来一次，否则关掉就等于永久静音。
   */
  const [updateBarDismissedKey, setUpdateBarDismissedKey] = useState<string | null>(null);
  const [launchpadClients, setLaunchpadClients] = useState<LaunchpadClient[]>([]);
  /** 磁贴面板开关：入口是侧栏头的产品 logo，没品牌位的皮肤回落内置触发按钮。 */
  const [launchpadOpen, setLaunchpadOpen] = useState(false);
  const [updaterErrorSeq, setUpdaterErrorSeq] = useState(0);
  const prevUpdaterStateRef = useRef<string | null>(null);
  useEffect(() => {
    const next = state.updater?.state ?? null;
    if (next === "error" && prevUpdaterStateRef.current !== "error") setUpdaterErrorSeq((n) => n + 1);
    prevUpdaterStateRef.current = next;
  }, [state.updater]);
  /** Only the updater states that carry a version can raise the bar or the chip. */
  const updateInfo = state.updater && "version" in state.updater ? state.updater : null;
  /** 顶栏铃铛角标：与通知中心、右下气泡读同一份 store。 */
  const noticeUnread = unreadCount(useNoticeHistory());
  /** 失败态也要能关掉，所以卡片的 key 不只来自版本号。 */
  const updateBarKey =
    state.updater === null ? null : state.updater.state === "error" ? `error#${updaterErrorSeq}` : (updateInfo?.version ?? null);
  const [topbarMoreOpen, setTopbarMoreOpen] = useState(false);
  const topbarMoreRef = useRef<HTMLDivElement>(null);
  const [automationJobsSyncNonce, setAutomationJobsSyncNonce] = useState(0);
  const automationRuntimeRef = useRef<{
    runScheduledJob(job: {
      jobId: string;
      fireId?: string;
      prompt: string;
      workspacePath: string;
      pick: import("./automation/automation-model").JobComposerPick;
    }): Promise<void>;
    notify(level: "info" | "error", message: string): void;
  }>({
    runScheduledJob: async () => {},
    notify: () => {},
  });
  const i18n = useMemo(() => makeI18n(state.settings.locale), [state.settings.locale]);
  /** 会话页实现（换骨）：皮肤决定用哪一套，未注册的皮肤回落到内置 ChatView。 */
  const SessionView = sessionViewFor(state.settings.workbenchSkin);
  /** 壳层侧栏槽位：terminal 皮肤用 TtySidebar，其余皮肤回落内置 Sidebar。 */
  const SkinSidebar = sidebarFor(state.settings.workbenchSkin) ?? Sidebar;
  /** terminal 皮肤专用壳层 chrome（菜单栏 logo / 标题提示符 / V3 方角图标）。 */
  const ttySkin = state.settings.workbenchSkin === "terminal";

  /**
   * 浮窗里已经有一份通知中心了，右侧那一份就收起：同一份历史摆两处，浮窗还正好压在面板上。
   * 只在「刚打开」那一刻动手，用户之后自己再开面板不算被抢。
   */
  const notifyWindowOpen = useNotifyWindow().open;
  const prevNotifyWindowOpen = useRef(false);
  const panelShowsNotifications = state.panelOpen && state.panelTab === "notifications";
  useEffect(() => {
    if (notifyWindowOpen && !prevNotifyWindowOpen.current && panelShowsNotifications) {
      dispatch({ type: "togglePanel", open: false });
    }
    prevNotifyWindowOpen.current = notifyWindowOpen;
  }, [notifyWindowOpen, panelShowsNotifications]);

  useEffect(() => {
    void invoke("app:info", {})
      .then((info) => {
        rememberAppInfo(info);
        setDevMode(resolveRendererDevMode(info));
        setAppVersion(info.version);
      })
      .catch(() => {
        /* keep Vite dev default */
      });
  }, []);

  const reloadUi = useCallback((hard: boolean) => {
    void invoke("dev:reload", { hard });
  }, []);
  const webviewT = useMemo(
    () => makeWebviewI18n(resolveWebviewLocale(state.settings.locale)).t,
    [state.settings.locale],
  );
  const t = i18n.t;
  /** 重启是破坏动作（未发送的输入、跑着的会话都会丢），点更新入口先过确认框。 */
  const installUpdate = useCallback(async () => {
    const ok = await confirmDialog({
      title: t("update.confirm.title", { version: updateInfo?.version ?? "" }),
      message: t("update.confirm.message"),
      confirmLabel: t("update.confirm.ok"),
    });
    if (ok) void invoke("updater:install", {});
  }, [t, updateInfo?.version]);
  /** 用户点「下载」才拉包：主进程 autoDownload 已关，检查更新只停在 available。 */
  const downloadUpdate = useCallback(() => {
    void invoke("updater:download", {});
  }, []);
  /** 暂停只中断字节流，已下的块留在主进程的 pending/ 里。 */
  const pauseUpdate = useCallback(() => {
    void invoke("updater:pause", {});
  }, []);
  /** 继续等于再来一次 download：主进程按状态文件跳过已完成的块。 */
  const resumeUpdate = useCallback(() => {
    void invoke("updater:resume", {});
  }, []);
  /** 取消会丢掉半成品，条回到「发现新版本」。 */
  const cancelUpdate = useCallback(() => {
    void invoke("updater:cancel", {});
  }, []);
  /**
   * 更新也要进通知中心：侧栏角标只在用户盯着侧栏时才看得见，而「有新版本」是那种
   * 错过就没人再提醒的事。一个状态只播报一次，下载/安装按钮直接挂在卡片上。
   */
  const announcedUpdate = useRef<string | null>(null);
  useEffect(() => {
    const u = state.updater;
    if (u === null || !("version" in u)) return;
    const key = `${u.state}#${u.version}`;
    if (announcedUpdate.current === key) return;
    announcedUpdate.current = key;
    if (u.state === "available") {
      pushNotice(
        "info",
        t("notif.updateAvailable", { version: u.version }),
        {
          label: t("notif.updateDownload"),
          run: downloadUpdate,
        },
        "official",
      );
    } else if (u.state === "downloaded") {
      pushNotice(
        "success",
        t("notif.updateReady", { version: u.version }),
        {
          label: t("notif.updateInstall"),
          run: () => void installUpdate(),
        },
        "official",
      );
    }
  }, [state.updater, t, downloadUpdate, installUpdate]);

  /**
   * 官方公告（`/laji/announcements.json`）：启动拉一次，30s 后补一次（首次可能早于桥就绪），
   * 之后每 6 小时一次。服务端没这份文件时调用方静默返回 0，不打扰任何人。
   */
  useEffect(() => {
    void pullAnnouncements();
    const retry = window.setTimeout(() => void pullAnnouncements(), 30_000);
    const timer = window.setInterval(() => void pullAnnouncements(), ANNOUNCEMENT_POLL_MS);
    return () => {
      window.clearTimeout(retry);
      window.clearInterval(timer);
    };
  }, []);
  // 皮肤包可声明 theme（skin.json），激活时整壳强制该主题 —— 暗色包不能在亮色主题下
  // 只画自己那几块、其余漏白。未声明 / 非包皮肤回落用户主题。useSkinPacks 同时负责
  // 订阅包列表（首次异步到达后本组件重渲染，主题随之切到位）。
  useSkinPacks();
  const theme =
    packThemeFor(state.settings.workbenchSkin, state.settings.workbenchSkinAccent) ??
    builtinSkinTheme(state.settings.workbenchSkin, state.settings.workbenchSkinAccent) ??
    resolveTheme(state.settings.theme, state.systemDark);
  const workspace = state.workspace?.current ?? null;
  const workspaceRoot = workspace?.path ?? null;
  /**
   * Thumbnails are read with a workspace-relative path, and the main process resolves it against
   * the workspace that is open *now*. Bind the loader to that same root so a chip restored from
   * another workspace re-reads under its own root instead of showing an empty card.
   */
  const loadPreviewForWorkspace = useCallback(
    (path: string) => (workspaceRoot === null ? Promise.resolve(null) : loadAttachmentPreview(workspaceRoot, path)),
    [workspaceRoot],
  );
  const resolvePrototypePreview = useCallback(async (path: string) => {
    if (workspaceRoot === null) return null;
    const url = await prototypePreviewUrl(workspaceRoot, path);
    const response = await fetch(url, { method: "HEAD" });
    return response.ok ? url : null;
  }, [workspaceRoot]);
  // Short references can resolve differently in two chats in the same workspace, so the
  // resolver carries both halves as its cache scope: a reopened session then paints
  // clickable file chips before the first probe answers.
  const sessionRootRunId = state.sessionView.sessionRootRunId;
  const checkMarkdownFileLinks = useMemo(
    () => Object.assign(
      (paths: string[], options?: { exact?: boolean }) => workspaceRoot === null
        ? Promise.resolve([])
        : invoke("files:checkMarkdownLinks", { workspaceRoot, paths, exact: options?.exact }),
      { scope: workspaceRoot === null ? undefined : `${workspaceRoot}::${sessionRootRunId ?? ""}` },
    ),
    [workspaceRoot, sessionRootRunId],
  );
  const [webPreview, setWebPreview] = useState<{ id: string; url: string } | null>(null);
  /**
   * 工作树的入口只在 git 仓库里给：「创建工作树」对一个非仓库工作区是必然失败的选择。
   * 缺省 `true`，避免首帧还没问到就把入口灰掉。
   */
  const [forkWorktreeAvailable, setForkWorktreeAvailable] = useState(true);
  useEffect(() => {
    if (workspaceRoot === null) {
      setForkWorktreeAvailable(true);
      return;
    }
    let alive = true;
    invoke("worktree:available", { workspaceRoot })
      .then((ok) => {
        if (alive) setForkWorktreeAvailable(ok === true);
      })
      .catch(() => {
        if (alive) setForkWorktreeAvailable(true);
      });
    return () => {
      alive = false;
    };
  }, [workspaceRoot]);
  const openWebLink = useCallback((url: string) => setWebPreview({ id: crypto.randomUUID(), url }), []);
  const closeWebPreview = useCallback((id: string) => {
    setWebPreview((current) => current?.id === id ? null : current);
  }, []);
  const commandActionsRef = useRef<{
    openEditor(path: string): void;
    focusAgent(): void;
    workspacePath(): string | null;
  }>({
    openEditor: () => {},
    focusAgent: () => {},
    workspacePath: () => null,
  });

  // ---------------------------------------------------------------- plumbing

  useEffect(() => {
    let cancelled = false;
    let offHost = () => {};
    let offDesktop = () => {};
    void (async () => {
      try {
        const b = await whenBridgeReady();
        if (cancelled) return;
        installPerfProbe();
        document.documentElement.dataset.platform = b.platform;
        offHost = onHostMessage((msg) => {
          if (msg.type === "notice") {
            // 主进程的 notice 带 level，以前只收 error，info 级别的全被丢。
            if (msg.level === "error") pushNotification(msg.message);
            else pushNotice("info", msg.message);
            return;
          }
          let hostMsg =
            msg.type === "init" || msg.type === "snapshot"
              ? { ...msg, conversation: normalizeConversationState(msg.conversation) }
              : msg;
          if (hostMsg.type === "snapshot" || hostMsg.type === "init") {
            const raw = msg.conversation.runs.length;
            const clean = hostMsg.conversation.runs.length;
            if (clean !== raw) {
              console.warn(`[nerve:renderer] ${hostMsg.type} dropped ${raw - clean} invalid run slot(s)`);
            }
          }
          probeHostMessage(hostMsg);
          dispatch({ type: "chat", action: { type: "host", msg: hostMsg } });
        });
        offDesktop = onDesktopEvent((event) => {
          if (event.type === "settings") {
            setSettingsReady(true);
          }
          // 安装/启用插件的进度推送落定后，刷新 Launchpad 的独立客户端磁贴。
          if (event.type === "pluginInstall") {
            loadLaunchpadClients();
          }
          /* 会话里的文件变更（变更 chip、Write 链接、checkpoint 预览）、
             Git log / push / Commit 的文件预览，一律进「审查变更」弹框 —— 参考 VS Code 多 diff
             编辑器的同一套渲染（逐文件折叠 section），单文件、多文件只是列表长度不同。 */
          if (event.type === "automation:jobsUpdated") {
            setAutomationJobsSyncNonce((n) => n + 1);
            dispatch({ type: "desktop", event });
            return;
          }
          if (event.type === "automation:fire") {
            const rt = automationRuntimeRef.current;
            setAutomationJobsSyncNonce((n) => n + 1);
            rt.notify("info", event.title);
            dispatch({ type: "desktop", event });
            return;
          }
          if (event.type === "openPluginEntry") {
            // 桌宠「小口袋」直接在宿主里开管家面板；插件没装/没加载时退出插件中心，
            // 让用户看到管家到底在不在（总比“点了没反应”强）。
            if (!openPluginEntry(event.key)) setPluginTrayOpen(true);
            return;
          }
          /* 文件变更一律进「审查变更」弹框：主进程已经把 original/modified 按 checkpoint（或
             git 基线）算好，这里只换个落点 —— 弹框里的渲染与变更面板完全同一套。 */
          if (event.type === "openDiff") {
            openGlobalRunReview(
              runReviewFromDiff({
                title: event.title,
                path: event.path,
                original: event.original,
                modified: event.modified,
              }),
            );
            return;
          }
          /* 「审查变更」弹框：主机按 checkpoint 构建同一份多文件 diff，只是落点换成模态
             （卡片上的「审查变更」）。surface 缺省仍走右侧面板。 */
          if (event.type === "openRunReview" && event.surface === "dialog") {
            openGlobalRunReview({ title: event.title, files: event.files });
            return;
          }
          dispatch({ type: "desktop", event });
          if (event.type !== "command") return;
          if (event.command === "newTask") {
            dispatch({ type: "route", route: "main" });
            post({ type: "newSession", draftId: makeDraftId() });
          } else if (event.command === "openAgent") {
            commandActionsRef.current.focusAgent();
          } else if (event.command === "findInPage") {
            setFindOpenNonce((n) => n + 1);
          }
        });
        const ws = await invoke("workspace:state", {});
        if (cancelled) return;
        dispatch({ type: "workspace", state: ws });
        // Load persisted preferences before `ready` so locale/theme match disk on force reload
        // (renderer initial state is DEFAULT_SETTINGS until this returns).
        // 皮肤包列表必须先于 settings 归一化落注册表，包皮肤 id 才不会被 normalize 打回 default。
        await loadSkinPacks();
        const settings = await invoke("settings:get", {});
        if (cancelled) return;
        dispatch({ type: "settings", settings });
        setSettingsReady(true);
        post({
          type: "ready",
          ...(ws.session?.selectedSessionRootRunId && ws.current?.path
            ? {
                selectedSessionRootRunId: ws.session.selectedSessionRootRunId,
                selectedSessionWorkspaceRoot: ws.current.path,
              }
            : {}),
        });
      } catch {
        /* preload never appeared — leave empty shell rather than crash React */
      }
    })();
    return () => {
      cancelled = true;
      offHost();
      offDesktop();
    };
    // Subscriptions and the initial fetches run once for the lifetime of the window.
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 壁纸 caption 染色：壁纸模式下按「壁纸顶部主色 + scrim」算出的原生窗控条底色。
  // null = 无壁纸 / 计算失败，主进程退回包声明的 chrome 配色。
  const [wallpaperTint, setWallpaperTint] = useState<string | null>(null);  // 原生标题栏（titleBarOverlay）只能由主进程画，而它的主题解析与本文件是两条独立路径
  // （首屏默认值、设置往返失败、系统主题漂移）。把这里实际生效的主题回传，避免右上角停在旧颜色。
  //
  // layout 阶段而不是 effect 阶段：弹框的遮罩是本次提交就画的，而 caption 要跨进程才变色，
  // 放在 effect 里会让右上角先亮后暗闪一下。`dimmed` 在主进程侧是粘滞的，所以设置往返
  // （settings:set -> applySettings）不会把它冲掉。
  useLayoutEffect(() => {
    if (!settingsReady) return;
    void invoke("desktop:chromeTheme", {
      // 深色皮肤铺的也是深色皮，但上面这个 `theme` 只是用户设置的主题；
      // 直接上报它，用漫色主题 + 深色皮肤时右上角窗控区就会白成一块。
      theme: packThemeFor(state.settings.workbenchSkin, state.settings.workbenchSkinAccent) ?? theme,
      dimmed: state.route === "settings",
      skin: state.settings.workbenchSkin,
      accent: state.settings.workbenchSkinAccent,
      chromeColor: wallpaperTint ?? undefined,
    }).catch(() => {
      /* best effort: without the report main keeps its own resolution */
    });
  }, [
    settingsReady,
    theme,
    state.route === "settings",
    state.settings.workbenchSkin,
    state.settings.workbenchSkinAccent,
    wallpaperTint,
  ]);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = DESKTOP_UI_STYLE;
  }, []);

  // 皮肤：dataset 驱动 `@laji/ui/skins` 里的作用域样式，样式本身在 main.tsx 装配。
  // 配色变体（data-skin-accent）同样挂根节点；terminal.css 按 `[data-workbench-skin="terminal"][data-skin-accent=…]` 接管。
  // layout 阶段而不是 effect 阶段：皮肤切换时组件树本次 commit 就换新并绘制，dataset 若等
  // effect（绘制后）才挂上，会有一帧骨架类名已是新皮肤、作用域选择器却匹配不上 → 整页样式
  // 瞬间裸奔。与上方 chromeTheme 的闪色是同一类问题，必须在绘制前就位。
  useLayoutEffect(() => {
    document.documentElement.dataset.workbenchSkin = state.settings.workbenchSkin;
    document.documentElement.dataset.skinAccent = state.settings.workbenchSkinAccent;
  }, [state.settings.workbenchSkin, state.settings.workbenchSkinAccent]);


  // 视觉插件是装进某个皮肤的：切皮肤 = 换一批生效的界面插件，dataset 落定后重挂一轮。
  const skinForPlugins = state.settings.workbenchSkin;
  const firstSkinRef = useRef(true);
  useEffect(() => {
    if (firstSkinRef.current) {
      firstSkinRef.current = false;
      return; // 首帧的加载由 main.tsx 负责，避免重复 apply
    }
    void reloadVisualPlugins();
  }, [skinForPlugins]);

  // Launchpad 磁贴来自已安装启用的独立客户端插件；装/卸/状态变化后重拉一轮。
  const loadLaunchpadClients = useCallback(() => {
    invoke("plugins:list", {})
      .then((list) => setLaunchpadClients(clientsFromCards(list.plugins)))
      .catch(() => {
        /* 读不到就维持上一轮磁贴 */
      });
  }, []);

  useEffect(() => {
    loadLaunchpadClients();
    window.addEventListener(WEB_EXT_STATUS_EVENT, loadLaunchpadClients);
    return () => window.removeEventListener(WEB_EXT_STATUS_EVENT, loadLaunchpadClients);
  }, [loadLaunchpadClients]);

  // 皮肤包 CSS 注入：包皮肤 = default 骨架 + skin.css 动态覆盖（userData/skins/）。
  // rev（各包目录 mtime 之和）变化 = 有包被重装/删除，重新拉 CSS 或移除注入。
  // layout 阶段：CSS 缓存命中时（列表加载即预取）这里同步注入，和上方 dataset 翻转
  // 同一次 commit 内完成、都在绘制前 —— 否则包皮肤切换会闪一帧无样式。
  const { packs: skinPacks, rev: skinPacksRev } = useSkinPacks();
  /** 首帧就绪只上报一次：之后切皮肤不再通知主进程（窗口早就在了）。 */
  const uiReadySent = useRef(false);
  useLayoutEffect(() => {
    if (!settingsReady) return;
    // 包 CSS 注入完才告诉主进程「可以显示窗口了」——否则窗口先露一帧默认皮肤。
    // 列表加载阶段已 await 预取，命中缓存时这里是同步路径，只多一个微任务。
    void applySkinPackCss(state.settings.workbenchSkin, skinPacksRev)
      .catch(() => {})
      .then(() => {
        if (uiReadySent.current) return;
        uiReadySent.current = true;
        void invoke("ui:ready", {}).catch(() => {});
      });
  }, [settingsReady, state.settings.workbenchSkin, skinPacksRev]);

  // 皮肤包背景图：包声明 backgrounds 且（缺省或设置里）选中某张 → data URL 注入
  // `--laji-skin-wallpaper`，包 CSS 用 var() 消费；切走 / 无背景 → 移除变量。
  // 选值语义："" = 显式无背景；未设置 = 缺省用包第一张（开箱即有壁纸）。
  // 同时算 caption 染色（wallpaperTopTint）→ wallpaperTint → chromeTheme 上报。
  const activeSkinPack = skinPacks.find((p) => p.id === state.settings.workbenchSkin);
  const afterglow = state.settings.workbenchSkin === "afterglow" ? state.settings.afterglow : null;
  const afterglowTint = afterglow?.tint;
  const [wallpaperVideo, setWallpaperVideo] = useState<{ file: string; url: string } | null>(null);
  const activeWallpaperVideo = wallpaperVideo?.file === state.settings.workbenchWallpaper ? wallpaperVideo : null;
  useLayoutEffect(() => {
    const style = document.documentElement.style;
    if (afterglowTint === undefined) return;
    style.setProperty("--afterglow-wallpaper-tint", String(afterglowTint / 100));
    return () => {
      style.removeProperty("--afterglow-wallpaper-tint");
    };
  }, [afterglowTint]);

  useEffect(() => {
    const pack = activeSkinPack;
    const bgs = pack?.backgrounds ?? [];
    const chosen = state.settings.workbenchSkinBg[state.settings.workbenchSkin];
    const userFile = state.settings.workbenchWallpaper;
    // 未选择时用包声明的缺省背景（skin.json defaultBackground），否则第一张。
    const file = chosen === "" ? "" : chosen !== undefined && bgs.includes(chosen) ? chosen : (pack?.defaultBackground ?? bgs[0] ?? "");
    const root = document.documentElement;
    let alive = true;

    const paint = (url: string) => {
      setWallpaperVideo(null);
      root.style.setProperty("--laji-skin-wallpaper", `url("${url}")`);
      // 壁纸生效标记：壳层 CSS（app.css）据此铺壁纸层 + 让结构容器变透。
      root.dataset.skinWallpaper = "on";
      // scrim 由包 CSS 按变体注入，必须等本帧样式生效后再读 → 双 rAF。
      setWallpaperTint(null);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!alive) return;
          void wallpaperTopTint(url).then((tint) => {
            if (alive) setWallpaperTint(tint ?? canvasChromeColor());
          });
        }),
      );
    };
    const clear = () => {
      setWallpaperVideo(null);
      root.style.removeProperty("--laji-skin-wallpaper");
      delete root.dataset.skinWallpaper;
      // 无壁纸：caption 跟随画布底色，顶部原生条与主区一体。
      setWallpaperTint(canvasChromeColor());
    };
    const paintPack = async () => {
      if (file === "" || pack === undefined) {
        clear();
        return;
      }
      const url = await loadSkinBackground(pack.id, file, skinPacksRev);
      if (!alive) return;
      if (url) paint(url);
      else clear();
    };

    // 用户壁纸优先（跨皮肤保留），包背景只是没有它时的兑底。
    if (userFile === "") {
      void paintPack();
      return () => {
        alive = false;
      };
    }
    void loadWallpaper(userFile).then((url) => {
      if (!alive) return;
      // 文件被外部删掉 / 改名 → 回落包背景，不让壁纸层停在半死状态。
      if (url?.startsWith("laji-media://wallpapers/")) {
        clear();
        setWallpaperVideo({ file: userFile, url });
      } else if (url) paint(url);
      else void paintPack();
    });
    return () => {
      alive = false;
    };
  }, [
    skinPacks,
    skinPacksRev,
    activeSkinPack,
    state.settings.workbenchSkin,
    state.settings.workbenchSkinBg,
    state.settings.workbenchWallpaper,
    afterglowTint,
    theme,
  ]);

  const settingsRef = useRef(state.settings);
  settingsRef.current = state.settings;
  // 轮播 effect 不把 skinPacks 放依赖：数组引用一变就会重建定时器，5 分钟永远等不到。
  const skinPacksRef = useRef(skinPacks);
  skinPacksRef.current = skinPacks;

  useEffect(() => {
    document.documentElement.lang = state.settings.locale;
  }, [state.settings.locale]);

  // 主题指针：html[data-cursor-skin="on"] 由 app.css 换成主题箭头 + 手型；关闭时移除属性。
  // CURSOR_SKIN_ENABLED 关掉后，即使 state.json 里还存着 laji 也不再生效。
  useEffect(() => {
    const root = document.documentElement;
    if (CURSOR_SKIN_ENABLED && state.settings.cursorSkin === "laji") root.dataset.cursorSkin = "on";
    else delete root.dataset.cursorSkin;
  }, [state.settings.cursorSkin]);

  useEffect(() => {
    applyTypography(state.settings);
  }, [
    state.settings.uiFontSize,
    state.settings.harnessFontSize,
    state.settings.timelineMetaFontSize,
    state.settings.editorFontSize,
    state.settings.uiFont,
    state.settings.monoFont,
    state.settings.textWeight,
  ]);

  const viewPrefsBootRef = useRef(true);
  useEffect(() => {
    if (!settingsReady) return;
    if (viewPrefsBootRef.current) {
      viewPrefsBootRef.current = false;
      return;
    }
    void invoke("settings:set", { settings: state.settings }).then(
      (saved) => dispatch({ type: "settings", settings: saved }),
      () => {
        /* view pref persist is best-effort */
      },
    );
  }, [settingsReady, state.settings.showSessionNav, state.settings.showFloatToolRail, state.settings.showTurnNav, state.settings.showActivityStrip]);

  useEffect(() => {
    if (!state.toast) return;
    const timer = setTimeout(() => dispatch({ type: "dismissToast" }), TOAST_MS);
    return () => clearTimeout(timer);
  }, [state.toast]);

  const refreshComposerSkills = useCallback(() => {
    void invoke("skills:list", {})
      .then((view) => {
        setComposerSkills(
          view.skills
            .filter((s) => s.enabled)
            .map((s) => ({ name: s.name, description: s.description })),
        );
      })
      .catch(() => setComposerSkills([]));
  }, []);

  const refreshComposerConnectors = useCallback(() => {
    void invoke("mcp:list", {})
      .then((view) => {
        setComposerConnectors(mcpServersToComposerConnectors(view.servers ?? []));
      })
      .catch(() => setComposerConnectors([]));
  }, []);

  const refreshComposerExperts = useCallback(() => {
    void Promise.all([invoke("experts:list", {}), invoke("experts:market", {})])
      .then(([list, market]) => {
        setComposerExperts(
          list.experts.map((e) => ({
            id: e.id,
            name: e.name,
            description: e.description,
            kind: e.kind === "team" ? "team" : "expert",
          })),
        );
        const installed = new Set(list.experts.map((e) => e.id));
        setComposerMarketExperts(
          market.experts
            .filter((e) => !installed.has(e.id))
            .map((e) => ({ id: e.id, name: e.name, description: e.description })),
        );
        setExpertDisplayNames(list.displayNames, list.memberTeams);
      })
      .catch(() => {
        setComposerExperts([]);
        setComposerMarketExperts([]);
      });
  }, []);

  useEffect(() => {
    refreshComposerSkills();
    refreshComposerConnectors();
    refreshComposerExperts();
  }, [
    refreshComposerSkills,
    refreshComposerConnectors,
    refreshComposerExperts,
    workspace?.path,
    state.route,
    state.chat.connection?.status,
  ]);

  const openSkillsPage = useCallback(() => dispatch({ type: "route", route: "skills" }), []);
  const openConnectorsPage = useCallback(() => dispatch({ type: "route", route: "connectors" }), []);
  const openExpertsPage = useCallback(() => dispatch({ type: "route", route: "experts" }), []);
  const openSkillDetail = useCallback(
    (name: string) => dispatch({ type: "route", route: "skills", hubFocus: name }),
    [],
  );
  const openConnectorDetail = useCallback(
    (name: string) => dispatch({ type: "route", route: "connectors", hubFocus: name }),
    [],
  );
  const openExpertDetail = useCallback(
    (_id: string) => dispatch({ type: "route", route: "experts" }),
    [],
  );
  const clearHubFocus = useCallback(() => dispatch({ type: "hubFocusClear" }), []);

  // Errors go to the persistent bottom-right stack (IDEA balloons): a toast is
  // gone in four seconds and with it the actual problem; the card stays until
  // dismissed. Info feedback keeps the transient toast.
  //
  // `archive: false` 只闪 toast、不进通知中心：保存成功、已复制这类「我刚做了一件事」的
  // 回执照着做会直接把历史刷满（用户反馈过「已保存」堆了一屏）。仍在读屏的正经事件
  // （生成完成、上传结果、后台失败）才默认归档。
  const notify = useCallback((level: "info" | "error", message: string, opts?: { archive?: boolean }) => {
    if (level === "error") {
      pushNotification(message);
      return;
    }
    if (opts?.archive !== false) pushNotice("info", message);
    dispatch({ type: "toast", level, message });
  }, []);

  // Stable identity: an inline lambda here becomes a new reference every render, which used
  // to re-create useEditorWindows' refresh and re-run its mount effect on every render.
  const handleEditorError = useCallback((msg: string) => notify("error", msg), [notify]);

  const { openEditor: openEditorForWorkspace, visualState: editorVisualState } =
    useEditorWindows(handleEditorError);

  const openEditorFromSidebar = useCallback(
    (path: string, opts?: { forceNew?: boolean }) => {
      void openEditorForWorkspace(path, opts);
    },
    [openEditorForWorkspace],
  );

  const focusAgentWindow = useCallback(async () => {
    try {
      dispatch({ type: "route", route: "main" });
      await invoke("window:focusAgent", {});
    } catch (e) {
      notify("error", message(e));
    }
  }, [notify]);

  const openWorktreeInEditor = useCallback(
    async (run: RunListEntry) => {
      try {
        await invoke("worktree:openWindow", {
          workspaceRoot: run.workspaceRoot,
          sessionRootRunId: run.runId,
        });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  commandActionsRef.current = {
    openEditor: (path) => void openEditorForWorkspace(path),
    focusAgent: () => void focusAgentWindow(),
    workspacePath: () => state.workspace?.current?.path ?? null,
  };

  const uploadSkillFromComposer = useCallback(async () => {
    try {
      const picked = await invoke("skills:pickUpload", {});
      if (!picked) return;
      const scope = workspace?.path ? ("workspace" as const) : ("global" as const);
      await invoke("skills:upload", { sourcePath: picked, scope });
      refreshComposerSkills();
      notify("info", t("skills.uploaded"));
    } catch (e) {
      notify("error", t("error.generic", { detail: message(e) }));
    }
  }, [workspace?.path, refreshComposerSkills, notify, t]);

  const uploadExpertFromComposer = useCallback(async () => {
    try {
      const picked = await invoke("experts:pickUpload", {});
      if (!picked) return;
      const res = await invoke("experts:upload", { sourcePath: picked });
      refreshComposerExperts();
      const list = await invoke("experts:list", {});
      const card = list.experts.find((e) => e.id === res.id);
      notify("info", t("experts.uploaded", { name: card?.name ?? res.id }));
    } catch (e) {
      notify("error", t("error.generic", { detail: message(e) }));
    }
  }, [refreshComposerExperts, notify, t]);

  const installComposerExpert = useCallback(
    (id: string) => {
      void invoke("experts:install", { id }).then(() => {
        refreshComposerExperts();
        notify("info", t("experts.installed", { name: id }));
      });
    },
    [refreshComposerExperts, notify, t],
  );

  const onPanelError = useCallback((message: string) => notify("error", message), [notify]);

  const refreshWorkspace = useCallback(async () => {
    try {
      const ws = await invoke("workspace:state", {});
      dispatch({ type: "workspace", state: ws });
    } catch (e) {
      notify("error", t("error.generic", { detail: message(e) }));
    }
  }, [notify, t]);

  const refreshRuns = useCallback(async () => {
    try {
      const runs = await invoke("runs:list", {});
      dispatch({ type: "runs", runs });
    } catch (e) {
      dispatch({ type: "runsError", error: message(e) });
    }
  }, []);

  const current = activeRun(state.chat.conversation);
  const [desktopPermModal, setDesktopPermModal] = useState<DesktopPermissionsView | null>(null);
  const promptedDesktopRunsRef = useRef<Set<string>>(new Set());
  const currentHasComputerUse = Boolean(
    current &&
      current.status === "running" &&
      current.items.some(
        (it) =>
          it.kind === "tool" &&
          (it.toolName === "builtin:computer_use" || it.toolName === "builtin__computer_use"),
      ),
  );
  useEffect(() => {
    if (!current || !currentHasComputerUse) return;
    if (promptedDesktopRunsRef.current.has(current.runId)) return;
    promptedDesktopRunsRef.current.add(current.runId);
    let alive = true;
    void (async () => {
      try {
        const st = await invoke("desktop:permissionsStatus", {});
        if (alive && st.platform === "darwin" && (!st.accessibility || !st.screenRecording)) {
          setDesktopPermModal(st);
        }
      } catch {
        // Non-Electron preview environment.
      }
    })();
    return () => {
      alive = false;
    };
  }, [current?.runId, currentHasComputerUse]);
  const [draftSuppressed, setDraftSuppressed] = useState(false);
  /**
   * Last seen sidebar draft (id + workspace it was drafted in). The draft row is
   * normally synthesized from the live `sessionView`, so navigating to any session
   * erases the row while the staged composer content (keyed to that draft's
   * workspace, see `workspaceDraftScope`) survives — reading as "the draft vanished
   * from the sidebar but the text is still there". Remembering the id keeps the row
   * visible across navigation and lets 新建任务 / row click restore the same draft
   * instead of forking a fresh one.
   */
  const [keptDraft, setKeptDraft] = useState<{ draftId: string; workspacePath: string } | null>(null);

  // Track the active draft so its sidebar row survives navigating away (see keptDraft).
  useEffect(() => {
    if (draftSuppressed) return;
    const wsPath = state.workspace?.current?.path;
    const draftId = state.sessionView.draftId;
    if (state.sessionView.phase !== "draft" || !draftId || !wsPath) return;
    setKeptDraft((prev) =>
      prev && prev.draftId === draftId && prev.workspacePath === wsPath ? prev : { draftId, workspacePath: wsPath },
    );
  }, [draftSuppressed, state.sessionView.phase, state.sessionView.draftId, state.workspace?.current?.path]);

  const openBlankComposer = useCallback(() => {
    dispatch({ type: "route", route: "main" });
    if (state.workspace?.current) {
      setDraftSuppressed(false);
      // Reopen the kept draft — its staged content is still in the composer store —
      // instead of minting a new id that would orphan the sidebar row.
      post({ type: "newSession", draftId: keptDraft?.draftId ?? makeDraftId() });
    }
  }, [state.workspace?.current, keptDraft]);

  const startNewSession = useCallback(() => {
    openBlankComposer();
  }, [openBlankComposer]);

  // Refresh the task list on connection changes, run activity, and status transitions.
  const connectionStatus = state.chat.connection?.status ?? null;
  const runActive = current !== null;
  const runStatusSig = useMemo(
    () => normalizeConversationState(state.chat.conversation).runs.map((r) => `${r.runId}:${r.status}`).join("|"),
    [state.chat.conversation],
  );
  useEffect(() => {
    void refreshRuns();
  }, [connectionStatus, runActive, runStatusSig, state.workspace?.current?.path, refreshRuns]);

  const [hiddenRunIds, setHiddenRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const hideScheduledRun = useCallback((runId: string) => {
    const id = runId.trim();
    if (!id) return;
    setHiddenRunIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    void invoke("automation:runs:hide", { runId: id }).then(() => refreshRuns()).catch(() => {
      /* the next jobs save still records the id */
    });
  }, [refreshRuns]);
  const replayScheduledRun = useCallback((runId: string) => {
    post({ type: "replayRun", runId });
  }, []);

  const sessionRuns = useMemo(() => {
    const sessions = sessionTaskRuns(state.runs ?? []);
    return runsVisibleInWorkspaceSidebar(sessions).filter((run) => !hiddenRunIds.has(run.runId));
  }, [hiddenRunIds, state.runs]);

  // 工作台（皮肤）绑定的工作区一变，这里要重算：它们的会话不进主 Agent 侧栏。
  const studioBindings = useSyncExternalStore(subscribeBinding, studioBoundPaths, studioBoundPaths);

  const sidebarRuns = useMemo(() => {
    // 被某个工作台绑定的工作区，会话归那个皮肤：主 Agent 侧栏不列（含它自己的「更多会话」）。
    const runs = sessionRuns.filter((r) => !isStudioBoundPath(r.workspaceRoot));
    if (draftSuppressed) return runs;
    const others = runs.filter((r) => !isSidebarDraftRunId(r.runId));
    const draftId = state.sessionView.draftId;
    if (state.sessionView.phase === "draft" && draftId && workspace) {
      const draft = makeSidebarDraftEntry(workspace.path, draftId, t("sidebar.tasks.draft"));
      return [draft, ...others];
    }
    // Navigated away from a draft with staged content: keep its row under the
    // workspace where it was created. The content lives in the shared home-composer
    // store, so dropping the row would leave it floating with no handle.
    if (keptDraft) {
      const draft = makeSidebarDraftEntry(keptDraft.workspacePath, keptDraft.draftId, t("sidebar.tasks.draft"));
      return [draft, ...others];
    }
    return runs;
  }, [sessionRuns, state.sessionView, workspace, t, draftSuppressed, keptDraft, studioBindings]);

  /** 技能页的空间清单：和侧栏同一棵树（recent + 有会话的孤儿目录），绑定状态从 toolDefaultsByPath 取。 */
  const skillSpaces = useMemo(() => {
    const tree = buildWorkspaceTaskTree(state.workspace?.recent ?? [], sidebarRuns, {});
    const byKey = new Map(
      Object.entries(state.workspace?.toolDefaultsByPath ?? {}).map(([p, v]) => [workspaceKey(p), v]),
    );
    return tree.map((n) => ({ path: n.path, name: n.name, skills: byKey.get(workspaceKey(n.path))?.skills ?? [] }));
  }, [state.workspace, sidebarRuns]);

  // ---------------------------------------------------------------- actions

  // 与首页「选择工作空间」同一套系统目录对话框。只返回路径，不切换当前工作区。
  const pickWorkspacePath = useCallback(async (): Promise<string | null> => {
    try {
      return await invoke("workspace:pick", {});
    } catch (e) {
      notify("error", message(e));
      return null;
    }
  }, [notify]);

  const patchScheduledFire = useCallback(
    async (
      jobId: string,
      fireId: string,
      patch: {
        status: "fail";
        label: string;
        note: string;
      },
    ) => {
      try {
        await invoke("automation:fire:patch", {
          jobId,
          fireId,
          status: patch.status,
          label: patch.label,
          note: patch.note,
          duration: "—",
        });
        setAutomationJobsSyncNonce((n) => n + 1);
      } catch {
        /* best-effort */
      }
    },
    [],
  );

  const runScheduledJob = useCallback(
    async (job: {
      jobId: string;
      fireId?: string;
      prompt: string;
      workspacePath: string;
      pick: import("./automation/automation-model").JobComposerPick;
    }) => {
      const prompt = job.prompt.trim();
      const failFire = async (note: string) => {
        if (!job.fireId) return;
        await patchScheduledFire(job.jobId, job.fireId, {
          status: "fail",
          label: t("automation.logs.fail"),
          note,
        });
      };
      if (!prompt) {
        notify("error", t("automation.form.err.prompt"));
        await failFire(t("automation.form.err.prompt"));
        return;
      }
      const path = resolveScheduledJobWorkspacePath(
        job.workspacePath,
        state.workspace?.recent ?? [],
        state.workspace?.current?.path,
      );
      if (!path) {
        notify("error", t("automation.err.noWorkspace"));
        await failFire(t("automation.err.noWorkspace"));
        return;
      }
      try {
        if (!state.workspace?.current || !sameWorkspace(state.workspace.current.path, path)) {
          const ws = await invoke("workspace:open", { path });
          dispatch({ type: "workspace", state: ws });
        }
      } catch (e) {
        notify("error", message(e));
        await failFire(message(e));
        return;
      }
      post({
        type: "beginTask",
        text: scheduledJobPrompt(prompt, job.pick),
        mode: job.pick.mode,
        modelId: resolveScheduledJobModelId(job.pick, state.chat.modelId),
        sandboxScope: job.pick.sandboxScope,
        memoryPolicy: job.pick.memoryPolicy,
        options: scheduledJobSendOptions(job.pick, job.jobId, job.fireId),
      });
    },
    [notify, patchScheduledFire, state.chat.modelId, state.workspace, t],
  );

  useEffect(() => {
    automationRuntimeRef.current.runScheduledJob = runScheduledJob;
    automationRuntimeRef.current.notify = notify;
  }, [notify, runScheduledJob]);

  const pickWorkspace = useCallback(async () => {
    const picked = await pickWorkspacePath();
    if (!picked) return;
    try {
      const ws = await invoke("workspace:open", { path: picked });
      dispatch({ type: "workspace", state: ws });
      void refreshRuns();
    } catch (e) {
      notify("error", message(e));
    }
  }, [notify, pickWorkspacePath, refreshRuns]);

  const openCodeFromHeader = useCallback(() => {
    const path = state.workspace?.current?.path;
    if (!path) {
      void pickWorkspace();
      return;
    }
    openEditorFromSidebar(path);
  }, [openEditorFromSidebar, pickWorkspace, state.workspace?.current?.path]);

  const codeEditorState = state.workspace?.current?.path
    ? editorVisualState(state.workspace.current.path)
    : "idle";

  const openWorkspace = useCallback(
    async (path: string) => {
      try {
        const ws = await invoke("workspace:open", { path });
        dispatch({ type: "workspace", state: ws });
        void refreshRuns();
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, refreshRuns],
  );

  const removeWorkspace = useCallback(
    async (path: string) => {
      try {
        const taskRuns = sessionRuns.filter(
          (r) => sameWorkspace(r.workspaceRoot, path) && !r.isDraft && !isSidebarDraftRunId(r.runId),
        );
        if (taskRuns.length > 0) {
          const name = state.workspace?.recent?.find((w) => sameWorkspace(w.path, path))?.name ?? path;
          const ok = await confirmDialog({
            title: t("sidebar.spaces.removeConfirm.title", { name }),
            message: t("sidebar.spaces.removeConfirm.body", { n: taskRuns.length }),
            confirmLabel: t("sidebar.spaces.removeConfirm.action"),
            danger: true,
          });
          if (!ok) return;
          // 单个会话清理失败不能中断整个工作区移除：否则一个删不掉的会话
          // 会让这个工作区永远留在侧栏（目录已不存在时尤其常见）。
          const failures: string[] = [];
          for (const run of taskRuns) {
            try {
              await invoke("runs:dismiss", { workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
            } catch (e) {
              failures.push(message(e));
            }
          }
          if (taskRuns.some((r) => r.runId === sidebarActiveId(state.sessionView))) {
            openBlankComposer();
          }
          await refreshRuns();
          if (failures.length > 0) {
            notify("error", t("sidebar.spaces.removePartial", { n: failures.length, detail: failures[0] ?? "" }));
          }
        }
        const ws = await invoke("workspace:remove", { path });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, sessionRuns, state.workspace?.recent, state.sessionView, openBlankComposer, refreshRuns, t],
  );

  const reorderWorkspaces = useCallback(
    async (paths: string[]) => {
      try {
        const ws = await invoke("workspace:reorder", { paths });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const revealWorkspaceInFolder = useCallback(
    (path: string) => {
      void invoke("workspace:revealInFolder", { path }).catch((e: unknown) => notify("error", message(e)));
    },
    [notify],
  );

  const reloadSelectedSession = useCallback(
    async (runId: string) => {
      const wsPath = state.workspace?.current?.path;
      const entry = sessionRuns.find(
        (r) => r.runId === runId && wsPath !== undefined && sameWorkspace(r.workspaceRoot, wsPath),
      );
      if (!entry || !wsPath) {
        notify("error", t("session.openTimeout"));
        return;
      }
      try {
        await invoke("runs:open", { runId: entry.runId, workspaceRoot: entry.workspaceRoot });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, sessionRuns, state.workspace?.current?.path, t],
  );

  /** Open a run from the sidebar: host loads atomically and pushes sessionView + snapshot. */
  const openRun = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        openBlankComposer();
        return;
      }
      /** 打开成局后让侧栏把这条会话滚进可视区（命令面板/搜索入口可能落在折叠空间或窗口外）。 */
      const requestReveal = () => setSidebarReveal((prev) => ({ runId: run.runId, n: (prev?.n ?? 0) + 1 }));
      const ws = state.workspace?.current?.path;
      if (
        state.sessionView.phase === "ready" &&
        state.sessionView.sessionRootRunId === run.runId &&
        sameWorkspace(run.workspaceRoot, ws)
      ) {
        requestReveal();
        return;
      }
      dispatch({ type: "route", route: "main" });
      try {
        await invoke("runs:open", { runId: run.runId, workspaceRoot: run.workspaceRoot });
        const wsState = await invoke("workspace:state", {});
        dispatch({ type: "workspace", state: wsState });
        requestReveal();
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, openBlankComposer, state.sessionView, state.workspace?.current?.path],
  );

  const hasConversation = normalizeConversationState(state.chat.conversation).runs.length > 0;

  const beginNewTaskInWorkspace = useCallback(
    async (path: string) => {
      const currentPath = state.workspace?.current?.path ?? null;
      if (currentPath === null || !sameWorkspace(path, currentPath)) {
        try {
          const ws = await invoke("workspace:open", { path });
          dispatch({ type: "workspace", state: ws });
        } catch (e) {
          notify("error", message(e));
          return;
        }
      }
      dispatch({ type: "route", route: "main" });
      openBlankComposer();
    },
    [state.workspace, notify, openBlankComposer],
  );

  const onWorkspaceNewTask = useCallback(
    (path: string) => {
      void beginNewTaskInWorkspace(path);
    },
    [beginNewTaskInWorkspace],
  );

  const onWorkspaceToolDefaultsChange = useCallback(
    async (path: string, patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) => {
      try {
        const ws = await invoke("workspace:setToolDefaults", { path, ...patch });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const onRenameTask = useCallback(
    async (run: RunListEntry, title: string) => {
      try {
        const ws = await invoke("session:setTaskTitle", {
          path: run.workspaceRoot,
          sessionRootRunId: run.runId,
          title,
        });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const onTogglePinTask = useCallback(
    async (run: RunListEntry, pinned: boolean) => {
      try {
        const ws = await invoke("session:setTaskPinned", {
          path: run.workspaceRoot,
          sessionRootRunId: run.runId,
          pinned,
        });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const onToggleArchiveTask = useCallback(
    async (run: RunListEntry, archived: boolean) => {
      try {
        const ws = await invoke("session:setTaskArchived", {
          path: run.workspaceRoot,
          sessionRootRunId: run.runId,
          archived,
        });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const onShareTask = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) return;
      dispatch({ type: "route", route: "main" });
      try {
        await invoke("session:share", { runId: run.runId, workspaceRoot: run.workspaceRoot });
        const wsState = await invoke("workspace:state", {});
        dispatch({ type: "workspace", state: wsState });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const saveSettings = useCallback(
    async (settings: DesktopSettings, opts?: { silent?: boolean }) => {
      try {
        const saved = await invoke("settings:set", { settings });
        dispatch({ type: "settings", settings: saved });
        // 快切弹层会连发（拖滑杆/连点）：不弹「已保存」，提示只留给设置页的整页保存。
        // 整页保存也只是一句回执：闪一下即可，不往通知中心记「已保存」。
        if (!opts?.silent) notify("info", t("settings.saved"), { archive: false });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, t],
  );

  /**
   * MCP 信任规则写入/撤销：只动 `allowRules`，和设置页那张规则表是同一份数据。
   * 其余设置原样带回，避免把快切弹层的未保存状态带宽。
   */
  const setMcpTrust = useCallback(
    (rule: string, trusted: boolean) => {
      const cur = settingsRef.current;
      const allow = cur.allowRules ?? [];
      if (allow.includes(rule) === trusted) return;
      const next = trusted ? [...allow, rule] : allow.filter((r) => r !== rule);
      void saveSettings({ ...cur, allowRules: next }, { silent: true });
    },
    [saveSettings],
  );

  // 背景轮播：把「当前皮肤包的 backgrounds」和「自己上传的壁纸」当成同一个池子，
  // 按顺序轮换到底——不是只轮上传的那几张。每次 tick 重新拼池子，所以中途
  // 加图/换皮肤都会在下一轮生效。显式选「无背景」时不轮（那是主动关掉壁纸）。
  // 必须放在 saveSettings 之后：`const` 有暂时性死区，依赖数组在渲染时就会求值，
  // 声明前引用会直接抛 "Cannot access 'saveSettings' before initialization"。
  useEffect(() => {
    const min = state.settings.workbenchWallpaperRotateMin;
    if (min <= 0) return;
    const tick = () => {
      void listWallpapers().then((list) => {
        const cur = settingsRef.current;
        const packId = cur.workbenchSkin;
        const pack = skinPacksRef.current.find((p) => p.id === packId);
        const next = nextBackgroundInRotation({
          packBackgrounds: pack?.backgrounds ?? [],
          defaultBackground: pack?.defaultBackground,
          chosen: cur.workbenchSkinBg[packId],
          wallpapers: list.map((w) => w.file),
          currentWallpaper: cur.workbenchWallpaper,
        });
        if (next === null) return;
        const now = settingsRef.current;
        if (next.kind === "user") {
          if (next.file === now.workbenchWallpaper) return;
          void saveSettings({ ...now, workbenchWallpaper: next.file }, { silent: true });
          return;
        }
        // 轮到包背景：清空用户壁纸选择，并把包背景写成这一张。
        void saveSettings(
          {
            ...now,
            workbenchWallpaper: "",
            workbenchSkinBg: { ...now.workbenchSkinBg, [now.workbenchSkin]: next.file },
          },
          { silent: true },
        );
      });
    };
    const timer = window.setInterval(tick, min * 60_000);
    return () => window.clearInterval(timer);
  }, [state.settings.workbenchWallpaperRotateMin, saveSettings]);

  /**
   * 创意工坊装/卸插件要换皮肤：和快切弹层走同一条 `settings:set` 链路，
   * 配色变体沿用「目标皮肤有当前值就留、否则回落第一项」的规则。
   */
  const applyWorkbenchSkin = useCallback(
    (skin: string) => {
      if (!settingsReady) return;
      const current = settingsRef.current;
      const pack = skinPacksRef.current.find((p) => p.id === skin);
      const choices =
        pack?.accents ??
        SKIN_PACKAGES.find((p: { id: string; accents: readonly string[] }) => p.id === skin)?.accents ??
        [];
      const accent =
        choices.length > 0
          ? choices.includes(current.workbenchSkinAccent)
            ? current.workbenchSkinAccent
            : choices[0]
          : current.workbenchSkinAccent;
      void saveSettings(
        { ...current, workbenchSkin: skin, workbenchSkinAccent: accent },
        { silent: true },
      );
    },
    [saveSettings, settingsReady],
  );

  const applyPick = useCallback((path: string) => {
    pickSeq.current += 1;
    setPickedFile({ id: pickSeq.current, path });
    dispatch({ type: "filePicker", open: false });
  }, []);

  useEffect(() => {
    const pending = state.pendingAttach;
    if (!pending) return;
    applyPick(pending.path);
  }, [state.pendingAttach, applyPick]);

  const attachPath = useCallback(
    (path: string) => {
      applyPick(path);
      dispatch({ type: "route", route: "main" });
    },
    [applyPick],
  );

  const [folderPrompt, setFolderPrompt] = useState<string[]>([]);
  const [referenceScopes, setReferenceScopes] = useState<Array<{ path: string; mode: "read" | "write" }>>([]);
  const referenceDirs = useMemo(() => referenceScopes.map((d) => d.path), [referenceScopes]);

  // 引用目录是按工作区记账的（`.laji/reference-dirs.json`），换工作区就重读一次。
  useEffect(() => {
    setFolderPrompt([]);
    if (!workspace) {
      setReferenceScopes([]);
      return;
    }
    let alive = true;
    void invoke("refs:scopes", {}).then(
      (dirs) => {
        if (alive) setReferenceScopes(dirs);
      },
      () => {
        if (alive) setReferenceScopes([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [workspace]);

  const writeReferenceDirs = useCallback(
    async (dirs: readonly string[]) => {
      try {
        // 已在册的条目保留原模式，新条目默认只读：旧路径接口不能悄悄把权限降回去。
        const entries = dirs.map(
          (p) => referenceScopes.find((d) => d.path === p) ?? { path: p, mode: "read" as const },
        );
        const kept = await invoke("refs:setScopes", { entries });
        setReferenceScopes(kept);
        // 主进程会踢掉不存在 / 已在工作区内的目录，也可能截到上限。
        if (kept.length < dirs.length) notify("info", t("composer.refs.partial", { n: kept.length }));
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, t, referenceScopes],
  );

  const writeReferenceScopes = useCallback(
    async (entries: ReadonlyArray<{ path: string; mode: "read" | "write" }>) => {
      try {
        const kept = await invoke("refs:setScopes", { entries: [...entries] });
        setReferenceScopes(kept);
        if (kept.length < entries.length) notify("info", t("composer.refs.partial", { n: kept.length }));
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, t],
  );

  const onPasteAttach = useCallback(
    async (files: File[], origin?: "paste" | "drop", extraPaths?: string[]) => {
      if (!workspace) throw new Error(t("home.noWorkspace"));
      const { paths, directories, failures } = await savePasteAttachments(files, extraPaths, origin ?? "drop");
      // 多张里有一张读不到时不该整批失败：其余附件照常加上，失败的合成一句。
      if (failures.length === 1) notify("error", failures[0]!);
      else if (failures.length > 1) notify("error", failures.join("\n"));
      // 文件夹当不了附件：先问一句「引用为只读目录」还是「开成工作区」，
      // 不在这里替用户做主把当前会话切走。
      if (directories.length > 0) setFolderPrompt(directories);
      return paths;
    },
    [workspace, t, notify, webviewT],
  );

  const resolveFolders = useCallback(
    async (dirs: readonly string[], intent: "reference" | "workspace") => {
      setFolderPrompt([]);
      if (intent === "workspace") {
        const target = dirs[0];
        if (target !== undefined) await openWorkspace(target);
        return;
      }
      const next = [...referenceDirs];
      for (const dir of dirs) if (!next.includes(dir)) next.push(dir);
      await writeReferenceDirs(next);
    },
    [openWorkspace, referenceDirs, writeReferenceDirs],
  );

  const dismissFolders = useCallback(() => setFolderPrompt([]), []);

  const removeReferenceDir = useCallback(
    (dir: string) => {
      void writeReferenceDirs(referenceDirs.filter((d) => d !== dir));
    },
    [referenceDirs, writeReferenceDirs],
  );

  /** 沙箱档位菜单里的「＋ 添加目录…」：走同一个目录选择器，默认登记为只读。 */
  const addReferenceScope = useCallback(async () => {
    try {
      const picked = await invoke("workspace:pick", {});
      if (!picked) return;
      if (referenceScopes.some((d) => d.path === picked)) return;
      await writeReferenceScopes([...referenceScopes, { path: picked, mode: "read" }]);
    } catch (e) {
      notify("error", message(e));
    }
  }, [referenceScopes, writeReferenceScopes, notify]);

  const setReferenceScopeMode = useCallback(
    (dir: string, mode: "read" | "write") => {
      void writeReferenceScopes(referenceScopes.map((d) => (d.path === dir ? { path: d.path, mode } : d)));
    },
    [referenceScopes, writeReferenceScopes],
  );

  const removeReferenceScope = useCallback(
    (dir: string) => {
      void writeReferenceScopes(referenceScopes.filter((d) => d.path !== dir));
    },
    [referenceScopes, writeReferenceScopes],
  );

  const onPasteAttachError = useCallback(
    (detail: string) => {
      notify("error", webviewT("composer.paste.failed", { detail }));
    },
    [notify, webviewT],
  );

  const openAttachment = useCallback(
    (path: string) => {
      if (isImagePath(path)) {
        dispatch({ type: "openFile", path });
        return;
      }
      void invoke("files:read", { path }).then(
        (file) => {
          if (file.binary) {
            void invoke("files:openExternal", { path });
            return;
          }
          post({ type: "openFile", path });
        },
        () => void invoke("files:openExternal", { path }),
      );
    },
    [],
  );

  // 发送前门控：与 Editor Chat 面板（useAgentSession）共用同一个 hook，模型 id 的判定只在主进程。
  const sendGate = useSendGate();
  const send = useCallback(
    async (text: string, mode: UiMode, modelId: string, options: SendOptions): Promise<boolean> => {
      // The frame decides where the turn goes: a draft is not bound to a session yet, so the host
      // opens one; anything else names the session to append to. The host switches the pane by
      // sending the new frame, so there is nothing to set here.
      const sandboxScope = state.chat.sandboxScope;
      const meta = isSessionDraft(state.sessionView)
        ? { sandboxScope, forceNewSession: true }
        : {
            sandboxScope,
            sessionRootRunId: state.sessionView.sessionRootRunId ?? state.chat.conversation.runs[0]?.runId,
          };
      return await sendGate.send({ text, mode, modelId, options, meta });
    },
    [state.sessionView, state.chat.conversation.runs, state.chat.sandboxScope, sendGate.send],
  );
  // 创造模式（Studio）工作台的「生成」：不给插件另开一条路，就走上面这个 send ——
  // 同一套发送门控、同一个档位与模型、同一份配额。
  useEffect(() => {
    setStudioDispatcher(async ({ text, mediaPaths }) => {
      try {
        const sent = await send(text, state.chat.mode, state.chat.modelId, {
          attachActiveFile: false,
          attachSelection: false,
          ...(mediaPaths && mediaPaths.length ? { mediaPaths } : {}),
        });
        return sent
          ? { ok: true as const }
          : { ok: false as const, error: "发送被拦下：模型没配好，或这次弹框里取消了" };
      } catch (e) {
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
      }
    });
    return () => setStudioDispatcher(null);
  }, [send, state.chat.mode, state.chat.modelId]);
  // 工作台里的参考图：落成工作区文件和聊天里粘贴附件是同一套存储。
  useEffect(() => {
    setStudioAttacher(async (files) => {
      try {
        const saved = await savePasteAttachments(files);
        return { paths: saved.paths.filter((path) => path !== "") };
      } catch (e) {
        return { paths: [], error: e instanceof Error ? e.message : String(e) };
      }
    });
    return () => setStudioAttacher(null);
  }, []);
  const continueWorking = useCallback(
    (runId: string, followUpText?: string, mediaPaths?: string[]) => {
      post({ type: "resumeRun", runId, followUpText, mediaPaths });
    },
    [],
  );
  // 沙箱 / 记忆档位 / 工具面 / 模型同样按会话记忆：切换会话时恢复本会话的选择，
  // 没有手选记录就回默认值，不把上一个会话的选项带过去。mode 走上面的
  // `sessionModesRef`（它能从根 run 的档位兜底恢复），这四项根 run 上没有记录。
  const sessionComposerRef = useRef<Map<string, { sandboxScope?: import("@laji/client-core/shared/run-policy").UiSandboxScope; memoryPolicy?: import("@laji/client-core/shared/run-policy").UiMemoryPolicy; toolSurface?: UiToolSurface; modelId?: string }>>(new Map());
  const setSandboxScope = useCallback((sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope) => {
    dispatch({ type: "chat", action: { type: "setSandboxScope", sandboxScope } });
    post({ type: "setSandboxScope", sandboxScope });
    const rootId = state.sessionView.sessionRootRunId;
    if (rootId) {
      const saved = sessionComposerRef.current.get(rootId) ?? {};
      sessionComposerRef.current.set(rootId, { ...saved, sandboxScope });
    }
  }, [state.sessionView.sessionRootRunId]);
  // 模式档位按会话记忆：在 A 里选了 Plan，切到 B 不能跟着变 —— 发送路径
  // （`sendGate.send`）每次都带 `mode`，真正生效点在渲染端，所以恢复也在这里做。
  // 恢复基准是目标会话根 run 的档位（它就是这轮发送时用户选的档位），
  // 没有根 run 的新会话 / 草稿不碰，保留用户当前手选的档位。
  const sessionModesRef = useRef<Map<string, UiMode>>(new Map());
  const setMode = useCallback(
    (mode: UiMode) => {
      dispatch({ type: "chat", action: { type: "setMode", mode } });
      post({ type: "setMode", mode });
      const rootId = state.sessionView.sessionRootRunId;
      if (rootId) sessionModesRef.current.set(rootId, mode);
    },
    [state.sessionView.sessionRootRunId],
  );
  useEffect(() => {
    const rootId = state.sessionView.sessionRootRunId;
    if (!rootId) return;
    // 恢复基准：用户在本会话里手选过的档位优先；没有就用根 run 的档位
    // （它就是这轮发送时用户选的档位），两者都没有（新会话）不动。
    // 依赖带上根 run 的档位：切会话帧是异步到的，根 run 出现时也要补恢复一次；
    // 手选记录存在时优先，避免 run 档位变化反向覆盖用户选择。
    const userSet = sessionModesRef.current.get(rootId);
    const rootRun = state.chat.conversation.runs.find((r) => r.runId === rootId);
    const target = userSet ?? rootRun?.mode;
    if (target && target !== state.chat.mode) {
      dispatch({ type: "chat", action: { type: "setMode", mode: target } });
      post({ type: "setMode", mode: target });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessionView.sessionRootRunId, state.chat.conversation.runs.find((r) => r.runId === state.sessionView.sessionRootRunId)?.mode]);
  const sessionComposerPrevRootRef = useRef<string | null>(null);
  useEffect(() => {
    const rootId = state.sessionView.sessionRootRunId;
    const prev = sessionComposerPrevRootRef.current;
    if (rootId === prev) return;
    sessionComposerPrevRootRef.current = rootId;
    if (!rootId) return;
    if (prev === null) {
      // 草稿发出首个 run：输入框当前状态就是这个会话的选择，认领为记录，不回退。
      sessionComposerRef.current.set(rootId, {
        sandboxScope: state.chat.sandboxScope,
        memoryPolicy: state.chat.memoryPolicy,
        toolSurface: state.chat.toolSurface,
        modelId: state.chat.modelId,
      });
      return;
    }
    // 切到另一个会话：手选记录优先；没有记录的项回默认值，避免上一个会话的选择渗透。
    // 模型例外：根 run 的 modelId 是该会话实际用过的模型，优先于全局默认值。
    const saved = sessionComposerRef.current.get(rootId) ?? {};
    const rootRun = state.chat.conversation.runs.find((r) => r.runId === rootId);
    // 历史 run 记的是 daemon 侧 `provider/model_id` 标签，不是 picker id：先归一化再回传，
    // 否则主进程认不出来，会提示 unknown model 并把模型掉回 auto。
    const modelSelection = resolveModelSelection(
      state.chat.config?.models ?? [],
      saved.modelId ?? rootRun?.modelId ?? chatInitial.modelId,
      chatInitial.modelId,
    );
    const restored = {
      sandboxScope: saved.sandboxScope ?? chatInitial.sandboxScope,
      memoryPolicy: saved.memoryPolicy ?? chatInitial.memoryPolicy,
      toolSurface: saved.toolSurface ?? chatInitial.toolSurface,
      modelId: modelSelection.id,
    };
    if (restored.sandboxScope !== state.chat.sandboxScope) {
      dispatch({ type: "chat", action: { type: "setSandboxScope", sandboxScope: restored.sandboxScope } });
      post({ type: "setSandboxScope", sandboxScope: restored.sandboxScope });
    }
    if (restored.memoryPolicy !== state.chat.memoryPolicy) {
      dispatch({ type: "chat", action: { type: "setMemoryPolicy", memoryPolicy: restored.memoryPolicy } });
      post({ type: "setMemoryPolicy", memoryPolicy: restored.memoryPolicy });
    }
    if (restored.toolSurface !== state.chat.toolSurface) {
      dispatch({ type: "chat", action: { type: "setToolSurface", toolSurface: restored.toolSurface } });
      post({ type: "setToolSurface", toolSurface: restored.toolSurface });
    }
    if (restored.modelId && restored.modelId !== state.chat.modelId) {
      dispatch({ type: "chat", action: { type: "setModel", modelId: restored.modelId } });
      post({ type: "setModel", modelId: restored.modelId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessionView.sessionRootRunId]);
  const setMemoryPolicy = useCallback(
    (memoryPolicy: import("@laji/client-core/shared/run-policy").UiMemoryPolicy) => {
      dispatch({ type: "chat", action: { type: "setMemoryPolicy", memoryPolicy } });
      post({ type: "setMemoryPolicy", memoryPolicy });
      const rootId = state.sessionView.sessionRootRunId;
      if (rootId) {
        const saved = sessionComposerRef.current.get(rootId) ?? {};
        sessionComposerRef.current.set(rootId, { ...saved, memoryPolicy });
      }
    },
    [state.sessionView.sessionRootRunId],
  );
  const setToolSurface = useCallback((toolSurface: UiToolSurface) => {
    dispatch({ type: "chat", action: { type: "setToolSurface", toolSurface } });
    post({ type: "setToolSurface", toolSurface });
    const rootId = state.sessionView.sessionRootRunId;
    if (rootId) {
      const saved = sessionComposerRef.current.get(rootId) ?? {};
      sessionComposerRef.current.set(rootId, { ...saved, toolSurface });
    }
  }, [state.sessionView.sessionRootRunId]);
  const applyModel = useCallback((modelId: string) => {
    dispatch({ type: "chat", action: { type: "setModel", modelId } });
    post({ type: "setModel", modelId });
    const rootId = state.sessionView.sessionRootRunId;
    if (rootId) {
      const saved = sessionComposerRef.current.get(rootId) ?? {};
      sessionComposerRef.current.set(rootId, { ...saved, modelId });
    }
  }, [state.sessionView.sessionRootRunId]);
  /**
   * 目录模型按需物化：Composer 列出了已添加厂商的全部目录模型，选中一条还没写进
   * settings 的先补一条 profile 再切。等 `settings:set` 落地，daemon 才有这条 profile 可用。
   */
  const setModel = useCallback(
    (modelId: string) => {
      if (modelId.startsWith(PROFILE_MODEL_ID_PREFIX)) {
        const name = modelId.slice(PROFILE_MODEL_ID_PREFIX.length);
        const cur = settingsRef.current;
        if (!(cur.models ?? []).some((m) => m.id === name)) {
          const hit = catalogModelForProfile(name);
          if (hit) {
            // 目录补齐来的模型都属于该厂商的第一个账号；显式写上 accountId，
            // 否则同一厂商的第二个账号会把它当成自己的条目。
            const entry = newUserModelFromPreset(hit.presetId, hit.modelId, {
              id: providerKeyId(hit.presetId),
            });
            void saveSettings({ ...cur, models: [...(cur.models ?? []), entry] }, { silent: true }).then(() =>
              applyModel(modelId),
            );
            return;
          }
        }
      }
      applyModel(modelId);
    },
    [applyModel, saveSettings],
  );
  // Composer 的模型列表 = 设置里的 profile + 已添加厂商的目录全量（选中那条才物化）。
  const composerModelOptions = useMemo(
    () => withCatalogModels(state.chat.config?.models ?? [], state.settings.models ?? []),
    [state.chat.config?.models, state.settings.models],
  );
  // Per-model thinking effort (session-level; 0 = follow global `[model].reasoning_budget_tokens`).
  const [modelEfforts, setModelEfforts] = useState<Record<string, number>>({});
  const setModelEffort = useCallback((modelId: string, budget: number) => {
    setModelEfforts((prev) => {
      const next = { ...prev };
      if (budget > 0) next[modelId] = budget;
      else delete next[modelId];
      return next;
    });
    post({ type: "setModelEffort", modelId, budget });
  }, []);
  // Per-model context window (session-level; tokens, 0 = follow profile config).
  const [modelContexts, setModelContexts] = useState<Record<string, number>>({});
  const setModelContext = useCallback((modelId: string, tokens: number) => {
    setModelContexts((prev) => {
      const next = { ...prev };
      if (tokens > 0) next[modelId] = tokens;
      else delete next[modelId];
      return next;
    });
    post({ type: "setModelContext", modelId, tokens });
  }, []);
  // Global thinking effort (session-level): inherited by every model without its own override.
  // 1024 = «极速», the same默认 the daemon/picker fall back to.
  const [globalEffort, setGlobalEffort] = useState<number>(1024);
  const changeGlobalEffort = useCallback((budget: number) => {
    setGlobalEffort(budget);
    post({ type: "setGlobalEffort", budget });
  }, []);
  // 切工作区时主进程把该工作区记住的档位随 config 整份下发；没有这条回填，界面会一直挂着
  // 上一个工作区的值，看起来就不分工作区了。
  useEffect(() => {
    const config = state.chat.config;
    if (!config) return;
    const effort = config.globalEffort;
    setGlobalEffort(typeof effort === "number" && Number.isFinite(effort) && effort > 0 ? effort : 1024);
    setModelEfforts({ ...(config.modelEfforts ?? {}) });
  }, [state.chat.config]);
  const approve = useCallback((runId: string, callId: string, choice: ApprovalChoice) => post({ type: "approve", runId, callId, choice }), []);

  /**
   * 时间线审批卡上的「信任」：落一条 `tool:mcp:<server>:*` 放行规则，并放行当前这条。
   * 规则就是 `[permissions].allow` 的既有表达力，所以不新增配置项；撤销走同一份数据。
   */
  const trustMcpServer = useCallback(
    async (server: string, prompt: McpTrustPrompt) => {
      const rule = mcpTrustRule(server);
      const cur = settingsRef.current;
      if ((cur.denyRules ?? []).includes(rule)) {
        notify("error", t("settings.security.access.rule.conflict"));
        return;
      }
      const ok = await confirmDialog({
        title: t("connectors.trust.confirm.title", { name: server }),
        message: t("connectors.trust.confirm.body", { name: server }),
        confirmLabel: t("connectors.trust.action"),
      });
      if (!ok) return;
      const allow = cur.allowRules ?? [];
      if (!allow.includes(rule)) {
        void saveSettings({ ...cur, allowRules: [...allow, rule] }, { silent: true });
      }
      approve(prompt.runId, prompt.callId, "allow");
      notify("info", t("connectors.trust.done", { name: server }));
    },
    [approve, notify, saveSettings, t],
  );

  useEffect(
    () => registerMcpTrustHandler((server: string, prompt: McpTrustPrompt) => void trustMcpServer(server, prompt)),
    [trustMcpServer],
  );

  /** 全局待审批：整条会话所有 run 的 pending，不按当前视图过滤——换菜单也照样列。 */
  const currentSessionRootId =
    state.sessionView.sessionRootRunId ??
    normalizeConversationState(state.chat.conversation).runs[0]?.runId ??
    null;
  // 待办坞看的是**所有会话**的待办：主进程随帧下发 `crossAttention`（全部保留会话的
  // 审批 / 计划 / 提问 / 模式切换）。当前会话那份可能比主进程快半拍（乐观更新），
  // 两边合并后按 类型+runId+callId 去重。
  const globalAttention = useMemo<AttentionItem[]>(() => {
    return mergeGlobalAttention({
      conversation: state.chat.conversation,
      crossAttention: state.crossAttention,
      currentSessionRootId,
    });
  }, [currentSessionRootId, state.chat.conversation, state.crossAttention]);
  /* 插件事件出口：把「不处理就跑不下去」的待办翻成事件，交给 laji-plugin://
     客户端插件（消息通知等）自己决定发不发、发哪个渠道。去重与补发在
     plugin-events 里，这里只负责翻译。 */
  useEffect(() => {
    for (const item of globalAttention) {
      if (item.kind === "modeSwitch") continue;
      const sessionTitle = item.sessionTitle ?? null;
      if (item.kind === "approval") {
        const a = item.approval;
        publishPluginEvent({
          kind: "approval",
          at: Date.now(),
          runId: item.runId,
          callId: a.callId,
          title: `审批：${a.toolName}`,
          detail: a.argumentsJson || a.reason || "",
          sessionTitle,
        });
      } else if (item.kind === "plan") {
        publishPluginEvent({
          kind: "plan",
          at: Date.now(),
          runId: item.runId,
          callId: item.plan.callId,
          title: "计划待确认",
          detail: item.plan.planMarkdown,
          sessionTitle,
        });
      } else {
        const q = item.item;
        publishPluginEvent({
          kind: "questions",
          at: Date.now(),
          runId: item.runId,
          callId: q.callId,
          title: "提问待选",
          detail: q.steps?.[0]?.prompt ?? q.prompt,
          sessionTitle,
        });
      }
    }
  }, [globalAttention]);
  useEffect(() => {
    let index = 0;
    for (const run of normalizeConversationState(state.chat.conversation).runs) {
      for (const item of run.items) {
        if (item.kind !== "error") continue;
        index += 1;
        publishPluginEvent({
          kind: "error",
          at: Date.now(),
          runId: run.runId,
          callId: `${item.code || "error"}#${index}`,
          title: "运行错误",
          detail: item.message,
          sessionTitle: null,
        });
      }
    }
  }, [state.chat.conversation]);
  const decidePlan = useCallback(
    (runId: string, callId: string, choice: PlanChoice, editedPlan: string) => post({ type: "approvePlan", runId, callId, choice, editedPlan }),
    [],
  );
  const openPlanDoc = useCallback(
    (payload: OpenPlanPayload) => {
      let decision: PlanDecision = "pending";
      for (const run of normalizeConversationState(state.chat.conversation).runs) {
        if (run.runId !== payload.runId) continue;
        const item = run.items.find((i) => i.kind === "plan" && i.callId === payload.callId);
        if (item?.kind === "plan") decision = item.decision;
      }
      dispatch({
        type: "openPlan",
        runId: payload.runId,
        callId: payload.callId,
        title: payload.title,
        markdown: payload.markdown,
        path: payload.path,
        decision,
        editing: payload.editing,
      });
    },
    [state.chat.conversation],
  );
  const autoOpenedPlansRef = useRef(new Set<string>());
  useEffect(() => {
    dispatch({ type: "syncPlanFromConversation", conversation: state.chat.conversation });
  }, [state.chat.conversation]);
  useEffect(() => {
    for (const { runId, plan } of pendingPlans(state.chat.conversation)) {
      const id = planDocId(runId, plan.callId);
      if (autoOpenedPlansRef.current.has(id)) continue;
      autoOpenedPlansRef.current.add(id);
      const title = parsePlanTitle(plan.planMarkdown) ?? "Plan";
      dispatch({
        type: "openPlan",
        runId,
        callId: plan.callId,
        title,
        markdown: plan.planMarkdown,
        path: plan.planPath,
        decision: "pending",
      });
    }
  }, [state.chat.conversation]);
  const decideQuestions = useCallback(
    (runId: string, callId: string, choice: "answer" | "skip", answer: string) =>
      post({ type: "decideQuestions", runId, callId, choice, answer }),
    [],
  );
  const decideModeSwitch = useCallback(
    (runId: string, callId: string, choice: "approve" | "reject") => post({ type: "decideModeSwitch", runId, callId, choice }),
    [],
  );
  /** Open a run by id (plan continuation) through history replay. */
  const openRunById = useCallback((runId: string) => post({ type: "replayRun", runId }), []);
  const openSubagentRun = useCallback((runId: string) => {
    dispatch({ type: "chat", action: { type: "openSubagentDetail", runId } });
    post({ type: "openSubagentRun", runId });
  }, []);
  const closeSubagentRun = useCallback(() => {
    post({ type: "closeSubagentRun" });
    dispatch({ type: "chat", action: { type: "closeSubagentDetail" } });
  }, []);
  const openDiff = useCallback(
    (toolName: string, argumentsJson: string, preview: string, callId: string) => post({ type: "openDiff", toolName, argumentsJson, preview, callId }),
    [],
  );
  const openFile = useCallback((path: string, line?: number, endLine?: number, openMode?: "diff" | "file") => {
    post({
      type: "openFile",
      path,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(openMode !== undefined ? { openMode } : {}),
    });
  }, []);
  const openRunReview = useCallback(
    (runId: string, checkpointId: string, paths: string[], surface: "panel" | "dialog" = "panel") =>
      post({ type: "openRunReview", runId, checkpointId, paths, surface }),
    [],
  );

  const restoreCheckpoint = useCallback((runId: string, checkpointId: string) => post({ type: "restoreCheckpoint", runId, checkpointId }), []);
  const cancelTool = useCallback(
    (runId: string, callId: string, mode: import("@laji/client-core/shared/messages").ToolCancelMode) =>
      post({ type: "cancelTool", runId, callId, mode }),
    [],
  );

  const pushEditorContext = useCallback((editor: EditorContext) => {
    void invoke("editor:context", { editor });
  }, []);

  const activeSessionScope = isSessionDraft(state.sessionView)
    ? `draft:${state.sessionView.draftId}`
    : `session:${state.sessionView.sessionRootRunId ?? ""}`;

  useEffect(() => {
    setFileCommentsScope(activeSessionScope);
    setQuoteScope(activeSessionScope);
    dispatch({ type: "desktop", event: { type: "editorContext", editor: EMPTY_EDITOR_CONTEXT } });
    pushEditorContext(EMPTY_EDITOR_CONTEXT);
    setPickedFile(null);
  }, [activeSessionScope, pushEditorContext]);

  // ---------------------------------------------------------------- keyboard

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        dispatch({ type: "route", route: "main" });
        const wsPath = state.workspace?.current?.path;
        if (wsPath) {
          startNewSession();
        } else {
          void pickWorkspace();
        }
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setInlineEditOpen(true);
      } else if (mod && e.shiftKey && e.key === "/") {
        e.preventDefault();
        setKeybindingsOpen(true);
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        dispatch({ type: "palette", open: !state.paletteOpen });
      } else if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void pickWorkspace();
      } else if (mod && e.key === ",") {
        e.preventDefault();
        dispatch({ type: "route", route: state.route === "settings" ? "main" : "settings" });
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        void focusAgentWindow();
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        dispatch({ type: "toggleSidebar" });
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        dispatch({ type: "toggleFloatToolRail" });
      } else if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        dispatch({ type: "togglePanel" });
      } else if (devMode && mod && e.key.toLowerCase() === "r") {
        e.preventDefault();
        reloadUi(e.shiftKey);
      } else if (devMode && e.key === "F12") {
        e.preventDefault();
        void invoke("dev:toggleDevTools", {});
      } else if (e.key === "Escape") {
        if (document.documentElement.dataset.rcMediaFullscreen === "1") return;
        if (keybindingsOpen) {
          e.preventDefault();
          setKeybindingsOpen(false);
          return;
        }
        // Overlays own Escape: the palette/file picker close themselves and the
        // settings dialog closes itself — no run cancel from behind them.
        if (state.paletteOpen || state.filePickerOpen || state.route === "settings") return;
        // The bottom drawer is the innermost layer — Escape collapses it before the
        // run gets cancelled, so a glance at the log never kills a running turn.
        if (state.route === "main" && state.drawerOpen) {
          e.preventDefault();
          dispatch({ type: "toggleDrawer", open: false });
          return;
        }
        if (current) {
          e.preventDefault();
          post({ type: "cancelRun", runId: current.runId });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    keybindingsOpen,
    state.paletteOpen,
    state.filePickerOpen,
    state.route,
    state.drawerOpen,
    state.workspace?.current?.path,
    current,
    pickWorkspace,
    startNewSession,
    focusAgentWindow,
    devMode,
    reloadUi,
  ]);

  // ---------------------------------------------------------------- palette

  const sidebarActiveRunId = sidebarActiveId(state.sessionView);
  /** 面板等入口请求侧栏把某条会话滚进可视区；`n` 递增保证同一会话重复请求也能再触发。 */
  const [sidebarReveal, setSidebarReveal] = useState<{ runId: string; n: number } | null>(null);
  const revealSidebarDone = useCallback(() => setSidebarReveal(null), []);

  const dismissDraftRun = useCallback(
    async (run: RunListEntry) => {
      const wasActive = isSessionDraft(state.sessionView) && state.sessionView.draftId === run.runId;
      setDraftSuppressed(true);
      setKeptDraft((k) => (k && k.draftId === run.runId ? null : k));
      // Deleting the draft discards its staged content too — text and attachments
      // share the home-composer store keyed by the draft's **workspace**
      // (`workspaceDraftScope`), and the row was the only handle on them.
      const draftScope = workspaceDraftScope(run.workspaceRoot);
      writeComposerDraft(draftScope, "");
      writeComposerAttachments(draftScope, []);
      if (!wasActive) return;
      const wsPath = state.workspace?.current?.path;
      const fallback = sessionRuns.find(
        (r) =>
          !r.isDraft &&
          !isSidebarDraftRunId(r.runId) &&
          wsPath !== undefined &&
          sameWorkspace(r.workspaceRoot, wsPath),
      );
      if (fallback) {
        try {
          await invoke("runs:open", { runId: fallback.runId, workspaceRoot: fallback.workspaceRoot });
        } catch (e) {
          notify("error", message(e));
        }
      }
    },
    [notify, sessionRuns, state.sessionView, state.workspace?.current?.path],
  );

  const requestDismissRun = useCallback(
    (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        void dismissDraftRun(run);
        return;
      }
      setDismissConfirm(run);
    },
    [dismissDraftRun],
  );

  const executeDismissRun = useCallback(async () => {
    const run = dismissConfirm;
    if (!run) return;
    setDismissBusy(true);
    try {
      await invoke("runs:dismiss", { workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
      if (run.runId === sidebarActiveRunId) {
        openBlankComposer();
      }
      await refreshRuns();
      setDismissConfirm(null);
    } catch (e) {
      notify("error", message(e));
    } finally {
      setDismissBusy(false);
    }
  }, [sidebarActiveRunId, dismissConfirm, notify, openBlankComposer, refreshRuns]);

  const dismissRun = requestDismissRun;

  const commands = useMemo<PaletteCommand[]>(
    () => [
      { id: "inlineEdit", labelKey: "cmd.inlineEdit", run: () => setInlineEditOpen(true) },
      { id: "newTask", labelKey: "cmd.newTask", run: () => startNewSession() },
      { id: "findInPage", labelKey: "cmd.findInPage", run: () => setFindOpenNonce((n) => n + 1) },
      { id: "settings", labelKey: "cmd.settings", run: () => dispatch({ type: "route", route: "settings" }) },
      { id: "usage", labelKey: "cmd.usage", run: () => dispatch({ type: "route", route: "usage" }) },
      { id: "pickWorkspace", labelKey: "cmd.pickWorkspace", run: () => void pickWorkspace() },
      { id: "toggleSidebar", labelKey: "menu.view.sessionList", run: () => dispatch({ type: "toggleSidebar" }) },
      { id: "toggleTurnNav", labelKey: "menu.view.turnNav", run: () => dispatch({ type: "toggleTurnNav" }) },
      ...(devMode
        ? [
            {
              id: "toggleFloatToolRail",
              labelKey: "menu.view.floatTools",
              run: () => dispatch({ type: "toggleFloatToolRail" }),
            },
          ]
        : []),
      { id: "togglePanel", labelKey: "cmd.togglePanel", run: () => dispatch({ type: "togglePanel" }) },
      {
        id: "openAgentWindow",
        labelKey: "cmd.openAgentWindow",
        run: () => void focusAgentWindow(),
      },
      { id: "showTerminal", labelKey: "cmd.showTerminal", run: () => dispatch({ type: "togglePanel", open: true, tab: "terminal" }) },
      { id: "showTree", labelKey: "cmd.showTree", run: () => dispatch({ type: "togglePanel", open: true, tab: "tree" }) },
      {
        id: "showNotifications",
        labelKey: "cmd.showNotifications",
        run: () => dispatch({ type: "togglePanel", open: true, tab: "notifications" }),
      },
      // 不挂 devMode：打包版里没别的办法把面板填满，而这条只是本地演示数据。
      {
        id: "seedNotifications",
        labelKey: "cmd.seedNotifications",
        run: () => {
          seedDemo();
          dispatch({ type: "togglePanel", open: true, tab: "notifications" });
        },
      },
      { id: "restartDaemon", labelKey: "cmd.restartDaemon", run: () => post({ type: "restartDaemon" }) },
      { id: "stopRun", labelKey: "cmd.stopRun", run: () => current && post({ type: "cancelRun", runId: current.runId }) },
    ],
    [pickWorkspace, current, startNewSession, openEditorForWorkspace, focusAgentWindow, devMode, state.workspace?.current?.path],
  );

  // ---------------------------------------------------------------- render

  // One decision, taken from the frame and its rows (see `sessionPane`), then spread over the
  // three flags the layout below already reads.
  const pane = sessionPane(state.sessionView, hasConversation);
  const sessionLoadError = pane === "error";
  const showSessionLoading = pane === "loading";
  const inSession = pane === "chat";
  /**
   * 会话页是否顶上去。造梦（studio）的首页就长在会话页里，所以它没有会话时也算。
   * `inSession` 仍只表示「真的在一个会话里」，别的地方按旧语义用。
   */
  const sessionHosted = inSession || skinHostsHomeInSession(state.settings.workbenchSkin);
  const selectedSession = sessionRuns.find(
    (r) =>
      state.sessionView.sessionRootRunId !== null &&
      r.runId === state.sessionView.sessionRootRunId &&
      workspace !== null &&
      sameWorkspace(r.workspaceRoot, workspace.path),
  );
  const conversationTitle =
    state.sessionView.title ?? selectedSession?.title ?? state.chat.conversation.runs[0]?.prompt ?? "";

  const workspaceToolDefaults = workspace
    ? (state.workspace?.toolDefaultsByPath[workspace.path] ?? { skills: [], connectors: [], experts: [] })
    : { skills: [], connectors: [], experts: [] };
  const activeTaskId = sidebarActiveId(state.sessionView);
  const composerTools = composerToolSelection(state.workspace?.session, activeTaskId, workspaceToolDefaults);
  const toolDefaultsKey = workspace !== null && activeTaskId ? `${workspace.path}#${activeTaskId}` : null;
  /** Right panel open → narrow chat column, wide side panel (Changes / Files / Terminal / Tree). */
  const editorPaneFocus = state.route === "main" && state.panelOpen;

  /**
   * 浮窗「在会话中查看」：审批卡可能不在当前页（技能 / 智能体 / 新建任务），也可能属于
   * 还没打开的会话。先切回会话页、必要时载入该会话，再等会话流挂载出来滚到那张卡。
   */
  const locateApproval = useCallback(
    (callId: string, sessionRootRunId?: string) => {
      const selector = `[data-approval-call-id="${CSS.escape(callId)}"]`;
      const flash = (el: Element | null) => {
        if (!(el instanceof HTMLElement)) return;
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.add("approval-located");
        globalThis.setTimeout(() => el.classList.remove("approval-located"), 1700);
      };
      const hit = document.querySelector(selector);
      if (hit) {
        flash(hit);
        return;
      }
      if (state.route !== "main") dispatch({ type: "route", route: "main" });
      const rootId =
        state.sessionView.sessionRootRunId ??
        normalizeConversationState(state.chat.conversation).runs[0]?.runId ??
        null;
      const targetRoot = sessionRootRunId ?? rootId;
      // 属于别的会话的卡片不在当前 DOM 里：先把它切上来（runs:open 会连工作区一起换），
      // 下面的轮询会在它挂载后滚过去。
      const foreign = targetRoot !== null && targetRoot !== rootId;
      if (foreign) {
        const entry = sessionRuns.find((r) => r.runId === targetRoot);
        if (entry) void invoke("runs:open", { runId: entry.runId, workspaceRoot: entry.workspaceRoot });
      } else if (!inSession && rootId) {
        void reloadSelectedSession(rootId);
      }
      let tries = 0;
      const timer = globalThis.setInterval(() => {
        tries += 1;
        const el = document.querySelector(selector);
        if (el) {
          globalThis.clearInterval(timer);
          flash(el);
        } else if (tries >= 20) {
          globalThis.clearInterval(timer);
        }
      }, 100);
    },
    [
      dispatch,
      inSession,
      reloadSelectedSession,
      sessionRuns,
      state.chat.conversation,
      state.route,
      state.sessionView.sessionRootRunId,
    ],
  );
  const persistSessionToolDefaults = useCallback(
    (patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) => {
      if (!workspace || !activeTaskId) return;
      void (async () => {
        try {
          const ws = await invoke("session:setToolSelection", {
            path: workspace.path,
            sessionRootRunId: activeTaskId,
            skills: patch.defaultSkills,
            connectors: patch.defaultConnectors,
            experts: patch.defaultExperts,
          });
          dispatch({ type: "workspace", state: ws });
        } catch (e) {
          notify("error", message(e));
        }
      })();
    },
    [activeTaskId, notify, workspace],
  );

  useEffect(() => {
    const prev = prevSessionViewRef.current;
    prevSessionViewRef.current = state.sessionView;
    if (!workspace) return;
    if (
      prev.phase === "draft" &&
      prev.draftId &&
      state.sessionView.phase === "ready" &&
      state.sessionView.sessionRootRunId
    ) {
      void invoke("session:migrateToolSelection", {
        path: workspace.path,
        fromSessionRootRunId: prev.draftId,
        toSessionRootRunId: state.sessionView.sessionRootRunId,
      }).then(
        (ws) => dispatch({ type: "workspace", state: ws }),
        () => {},
      );
    }
    // Leaving the draft phase means either the draft was sent (the composer store
    // was emptied on submit) or the user navigated to a session. A sent/emptied
    // draft drops its kept sidebar row; a navigated-away draft with staged content
    // keeps it (see keptDraft).
    if (prev.phase === "draft" && prev.draftId && state.sessionView.phase !== "draft") {
      // 暂存桶按工作区切分：要读的是**这个草稿自己的**工作区（keptDraft 记着它），
      // 否则切了工作区就会把新工作区的空桶当成「草稿已清空」。
      const draftWorkspace = keptDraft && keptDraft.draftId === prev.draftId ? keptDraft.workspacePath : workspace.path;
      const scope = workspaceDraftScope(draftWorkspace);
      if (readComposerDraft(scope) === "" && readComposerAttachments(scope).length === 0) {
        setKeptDraft((k) => (k && k.draftId === prev.draftId ? null : k));
      }
    }
  }, [state.sessionView, workspace, keptDraft]);

  // 顶栏产物入口：会话内全部 run。必须是完整 `items`——时间线为了首帧预算会裁掉老行。
  const topbarArtifactRuns = useMemo(() => {
    const all = normalizeConversationState(state.chat.conversation).runs;
    const root = state.sessionView.sessionRootRunId?.trim();
    return root ? runsInSessionChain(all, root) : all;
  }, [state.chat.conversation, state.sessionView.sessionRootRunId]);

  /** 产物卡片的两个外动作：系统文件管理器定位 / 打开计划文档。顶栏入口与右栏页共用一个实现。 */
  const revealWorkspacePath = useCallback(
    (rel: string) => {
      const root = state.workspace?.current?.path;
      if (!root) return;
      const abs = /[\\/]$/.test(root) ? `${root}${rel}` : `${root}/${rel}`;
      revealWorkspaceInFolder(abs);
    },
    [state.workspace?.current?.path],
  );
  const openArtifactPlan = useCallback(
    (p: { callId: string; title: string; markdown: string; runId?: string }) =>
      openPlanDoc({ ...p, runId: p.runId || state.sessionView.sessionRootRunId || "" }),
    [openPlanDoc, state.sessionView.sessionRootRunId],
  );
  /** 产物卡「在浏览器中打开」：html/pdf 在应用内打开只会进编辑器，用户要的是渲染结果。 */
  const openArtifactInBrowser = useCallback((rel: string) => {
    void invoke("files:openInBrowser", { path: rel }).catch(() => {
      /* 没有默认浏览器/关联程序时会失败，不值得打断阅读 */
    });
  }, []);
  /** 变更行的「查看差异」：和主工作台的文件变更卡走同一条基线。 */
  const openFileInDiff = useCallback(
    (rel: string) => openFile(rel, undefined, undefined, "diff"),
    [openFile],
  );
  /** 产物预览：**只有一层弹框**，媒体播、文档读，按扩展名换内容。
   *  左键是「先看一眼」，不把人带进编辑器——打开/定位在右键菜单里。 */
  const [previewArtifact, setPreviewArtifact] = useState<ArtifactPreviewTarget | null>(null);
  /** 弹框里的 md / 源码：`files:read` already 就是这三个字段，截断与二进制由它报。 */
  const readArtifactText = useCallback(async (path: string): Promise<ArtifactTextPreview | null> => {
    try {
      const file = (await invoke("files:read", { path })) as Partial<ArtifactTextPreview>;
      return {
        content: file.content ?? "",
        truncated: Boolean(file.truncated),
        binary: Boolean(file.binary),
      };
    } catch {
      return null;
    }
  }, []);
  /** 产物卡 → 弹框目标；计划产物没有文件，仍回到计划卡的预览通路。 */
  const previewRunArtifact = useCallback(
    (artifact: RunArtifact) => {
      if (!artifact.path) {
        if (artifact.plan) openArtifactPlan({ ...artifact.plan, runId: artifact.runId });
        return;
      }
      setPreviewArtifact({ name: artifact.name, path: artifact.path, badge: artifact.badge });
    },
    [openArtifactPlan],
  );
  /** 产物卡「查看简介」：只问大小，分辨率与时长由渲染层自己量。 */
  const readArtifactInfo = useCallback(async (rel: string) => {
    try {
      const file = await invoke("files:read", { path: rel });
      return { sizeBytes: file.sizeBytes };
    } catch {
      return null;
    }
  }, []);
  /** 简介里的路径要给绝对路径：相对路径只在工作区里成立，用户拿去终端里用不了。 */
  const resolveArtifactPath = useCallback(async (rel: string) => {
    try {
      return await invoke("files:resolvePath", { path: rel });
    } catch {
      return null;
    }
  }, []);
  /** 图片「下载图片」：弹原生另存框，不直接往下载目录里塞。 */
  const saveArtifactImage = useCallback(
    (rel: string) => {
      void invoke("files:saveAs", { path: rel }).catch((e: unknown) =>
        notify("error", webviewT("artifacts.saveImageFailed", { detail: message(e) })),
      );
    },
    [notify, webviewT],
  );
  const artifactsTitle = webviewT("artifacts.title");
  const artifactCurrentRun = topbarArtifactRuns[topbarArtifactRuns.length - 1] ?? null;

  /** 消息里的产物条只做入口：点它把右栏切到「产物」页，并定位到那一轮，
   *  而不是永远落在最后一轮（否则点历史轮次的入口会看到别的东西）。
   *
   *  它是**开关**（和顶栏那个产物按钮同一语义）：面板正开着且就停在这一轮时，再点一下收起；
   *  开着但停的是别的轮次时，只把面板挪到这一轮、不关 —— 那时用户点的是「看这一轮的」。 */
  const [artifactFocusRunId, setArtifactFocusRunId] = useState<string | null>(null);
  const artifactsPanelOpen = state.panelOpen && state.panelTab === "artifacts";
  const artifactPanelRun =
    (artifactFocusRunId ? topbarArtifactRuns.find((run) => run.runId === artifactFocusRunId) : undefined) ??
    artifactCurrentRun;
  /** 面板此刻停在的那一轮（`null` = 面板没开在产物页），页脚据此画按下的状态。 */
  const artifactPanelRunId = artifactsPanelOpen ? (artifactPanelRun?.runId ?? null) : null;
  const openArtifactsPanel = useCallback(
    (runId: string) => {
      const closeThisTurn = artifactsPanelOpen && artifactPanelRunId === runId;
      setArtifactFocusRunId(closeThisTurn ? null : runId);
      dispatch({ type: "togglePanel", open: !closeThisTurn, tab: "artifacts" });
    },
    [artifactPanelRunId, artifactsPanelOpen],
  );

  /**
   * 产物页「会话」档里点某一轮：让会话滚回那一轮，同时把「本次任务」切到它 —— 点了这一轮，
   * 右上角还停在上一次打开面板时那一轮，等于点了个空。滚动交给会话页：它得先解除贴底跟随。
   */
  const locateArtifactRun = useCallback((runId: string) => {
    setArtifactFocusRunId(runId);
    requestRunLocate(runId);
  }, []);

  // 新一轮一开始就不再钉在旧轮上：这个「钉住」只该属于我刚点的那一次。否则「本次任务」会一直
  // 停在上一次打开面板的那一轮，新跑出来的产物全看不见。
  const latestArtifactRunId = artifactCurrentRun?.runId ?? null;
  useEffect(() => {
    setArtifactFocusRunId(null);
  }, [latestArtifactRunId]);

  // 顶栏按钮显隐（设置 → 通用 → 界面）；关掉的按钮收进右端「更多」，入口不会丢。
  const topbarHidden = state.settings.topbarHidden;
  const openTopbarRename = useCallback(() => {
    if (!selectedSession) return;
    setTopbarRename({ run: selectedSession, initialTitle: selectedSession.title ?? conversationTitle });
  }, [conversationTitle, selectedSession]);
  const shareTopbarSession = useCallback(() => {
    if (selectedSession) void onShareTask(selectedSession);
  }, [onShareTask, selectedSession]);
  const topbarMenuActions: Array<{ id: TopbarButtonId; icon: IconName; label: string; run(): void }> = [];
  if (topbarHidden.newChat) {
    topbarMenuActions.push({ id: "newChat", icon: "plus", label: t("topbar.newChat"), run: () => startNewSession() });
  }
  if (topbarHidden.rename) {
    topbarMenuActions.push({ id: "rename", icon: "pencil", label: t("topbar.rename"), run: openTopbarRename });
  }
  if (topbarHidden.share) {
    topbarMenuActions.push({ id: "share", icon: "upload", label: t("topbar.share"), run: shareTopbarSession });
  }
  if (topbarHidden.leftPane) {
    topbarMenuActions.push({ id: "leftPane", icon: "editorView", label: t("topbar.paneLeft"), run: () => dispatch({ type: "toggleSidebar" }) });
  }
  if (topbarHidden.rightPane) {
    topbarMenuActions.push({ id: "rightPane", icon: "editorView", label: t("panel.toggle"), run: () => dispatch({ type: "togglePanel" }) });
  }

  useEffect(() => {
    if (!topbarMoreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!topbarMoreRef.current?.contains(e.target as Node)) setTopbarMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [topbarMoreOpen]);

  // Timeline size is not carried by `runEventBatch` frames, so the probe reads it here.
  probeTimelineSize(state.chat.conversation);

    // Settings is a modal dialog: keep rendering the page it was opened from behind
  // the overlay. The reducer guarantees settingsReturnRoute !== "settings".
  const behindRoute = state.route === "settings" ? state.settingsReturnRoute : state.route;

  const composerFolders = useMemo<ComposerFoldersValue>(
    () => ({
      pending: workspace ? folderPrompt : EMPTY_DIRS,
      referenceDirs,
      referenceScopes,
      addScope: () => void addReferenceScope(),
      setScopeMode: (dir, mode) => setReferenceScopeMode(dir, mode),
      removeScope: (dir) => removeReferenceScope(dir),
      resolve: (dirs, intent) => void resolveFolders(dirs, intent),
      dismiss: dismissFolders,
      remove: (dir) => void removeReferenceDir(dir),
      reveal: (dir) => void invoke("workspace:revealInFolder", { path: dir }).catch(onPanelError),
    }),
    [
      workspace,
      folderPrompt,
      referenceDirs,
      referenceScopes,
      addReferenceScope,
      setReferenceScopeMode,
      removeReferenceScope,
      resolveFolders,
      dismissFolders,
      removeReferenceDir,
      onPanelError,
    ],
  );

  return (
    <I18nContext.Provider value={i18n}>
      <WebviewI18nProvider locale={resolveWebviewLocale(state.settings.locale)}>
      <MarkdownRendererProvider
        resolvePrototypePreview={workspaceRoot === null ? undefined : resolvePrototypePreview}
        onPrototypeAction={(action) => {
          const text = action.prompt?.trim() || (action.event ? `[Prototype] ${action.event}` : "");
          if (text) dispatch({ type: "prefillPrompt", text });
        }}
        checkFileLinks={checkMarkdownFileLinks}
        onOpenWebLink={openWebLink}
      >
      <UiStyleProvider value={DESKTOP_UI_STYLE}>
      <ComposerHiddenContext.Provider value={state.settings.composerHidden}>
      <ComposerFoldersProvider value={composerFolders}>
      <div
        className="nd-root nd-ui-laji"
        data-wallpaper-video={activeWallpaperVideo ? "on" : undefined}
        data-afterglow-motion={afterglow?.motion ? "on" : undefined}
        style={{
          "--nd-drawer-h": `${state.drawerHeight}px`,
          "--afterglow-wallpaper-blur": afterglow ? `${afterglow.blur}px` : undefined,
          "--afterglow-glass": afterglow ? `${afterglow.glass}%` : undefined,
        } as React.CSSProperties}
      >
        {activeWallpaperVideo ? (
          <WallpaperVideo key={activeWallpaperVideo.url} src={activeWallpaperVideo.url} onError={() => setWallpaperVideo(null)} />
        ) : null}
        <AppChrome
          tty={ttySkin}
          sessionNavOpen={state.settings.showSessionNav}
          turnNavOpen={state.settings.showTurnNav}
          floatToolRailOpen={devMode && state.settings.showFloatToolRail}
          panelOpen={state.panelOpen}
          showOpenAgent={false}
          onOpenFolder={() => void pickWorkspace()}
          onScreenshot={() => {
            void invoke("snip:start", {}).catch((e) => notify("error", message(e)));
          }}
          onPalette={() => dispatch({ type: "palette", open: !state.paletteOpen })}
          onOpenEditor={() => {
            const path = state.workspace?.current?.path;
            if (path) void openEditorForWorkspace(path);
            else void pickWorkspace();
          }}
          onSettings={() => dispatch({ type: "route", route: state.route === "settings" ? "main" : "settings" })}
          onSkin={() => {
            setAppearPopOpen(false);
            setSkinPopOpen((o) => !o);
          }}
          skinOpen={skinPopOpen}
          onNotifications={() => {
            // 铃铛是开关：中心正开着就收起，否则打开并切到通知页。
            if (panelShowsNotifications) dispatch({ type: "togglePanel", open: false });
            else dispatch({ type: "togglePanel", open: true, tab: "notifications" });
          }}
          notificationsOpen={panelShowsNotifications}
          noticeUnread={noticeUnread}
          onAppearance={() => {
            setSkinPopOpen(false);
            setAppearPopOpen((o) => !o);
          }}
          appearanceOpen={appearPopOpen}
          onToggleSessionNav={() => dispatch({ type: "toggleSidebar" })}
          onToggleTurnNav={() => dispatch({ type: "toggleTurnNav" })}
          onToggleFloatToolRail={() => dispatch({ type: "toggleFloatToolRail" })}
          activityStripOpen={state.settings.showActivityStrip}
          onToggleActivityStrip={() => dispatch({ type: "toggleActivityStrip" })}
          onTogglePanel={() => dispatch({ type: "togglePanel" })}
          onShowTerminal={() => dispatch({ type: "togglePanel", open: true, tab: "terminal" })}
          onShowTree={() => dispatch({ type: "togglePanel", open: true, tab: "tree" })}
          onContactUs={() => setContactOpen(true)}
          onCheckUpdate={() => setCheckUpdateOpen(true)}
          appVersion={appVersion ?? undefined}
          onKeyboardShortcuts={() => setKeybindingsOpen(true)}
          devMode={devMode}
          onReloadUi={() => reloadUi(false)}
          onForceReloadUi={() => reloadUi(true)}
          onToggleDevTools={() => void invoke("dev:toggleDevTools", {})}
          onOpenLogs={() => void invoke("dev:openLogs", {})}
        />

        <div className="nd-shell">
        <SkinMascotsLayer pack={activeSkinPack} rev={skinPacksRev} />
        {/* 宠物只挂在极光皮肤：其余皮肤还没调过气泡配色，不跟着上。 */}
        <PetLayer enabled={state.settings.workbenchSkin === "aurora" && !state.settings.petDesktop} />
        {state.settings.showSessionNav && (
          <>
          <SkinSidebar
            workspace={state.workspace}
            runs={sidebarRuns}
            runsError={state.runsError}
            activeRunId={sidebarActiveRunId}
            revealRequest={sidebarReveal}
            onRevealDone={revealSidebarDone}
            sessionView={state.sessionView}
            route={state.route}
            connection={state.chat.connection}
            settings={state.settings}
            onWorkspaceNewTask={onWorkspaceNewTask}
            onWorkspaceToolDefaultsChange={(path, patch) => void onWorkspaceToolDefaultsChange(path, patch)}
            onManageSkills={openSkillsPage}
            onUploadSkill={() => void uploadSkillFromComposer()}
            onManageConnectors={openConnectorsPage}
            onUploadExpert={() => void uploadExpertFromComposer()}
            onManageExperts={openExpertsPage}
            onOpenExpertDetail={openExpertDetail}
            onOpenSkillDetail={openSkillDetail}
            onOpenConnectorDetail={openConnectorDetail}
            onStartNewTask={() => startNewSession()}
            onSearch={() => dispatch({ type: "palette", open: true })}
            onNavigate={(route) => dispatch({ type: "route", route })}
            onOpenRun={(run) => void openRun(run)}
            onDismissRun={(run) => void dismissRun(run)}
            onOpenWorkspace={(p) => void openWorkspace(p)}
            onRemoveWorkspace={(p) => void removeWorkspace(p)}
            onReorderWorkspaces={(paths) => void reorderWorkspaces(paths)}
            onPickWorkspace={() => void pickWorkspace()}
            onOpenEditor={(path, opts) => openEditorFromSidebar(path, opts)}
            onRevealInFolder={revealWorkspaceInFolder}
            onOpenWorktreeInEditor={(run) => void openWorktreeInEditor(run)}
            onRenameTask={(run, title) => void onRenameTask(run, title)}
            onTogglePinTask={(run, pinned) => void onTogglePinTask(run, pinned)}
            onToggleArchiveTask={(run, archived) => void onToggleArchiveTask(run, archived)}
            onShareTask={(run) => void onShareTask(run)}
            onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
            onDaemonClick={() => post({ type: "reconnect" })}
            updater={state.updater}
            updateBarDismissed={updateBarKey === null || updateBarDismissedKey === updateBarKey}
            onDismissUpdateBar={() => {
              if (updateBarKey !== null) setUpdateBarDismissedKey(updateBarKey);
            }}
            onInstallUpdate={() => void installUpdate()}
            onDownloadUpdate={downloadUpdate}
            onPauseUpdate={pauseUpdate}
            onResumeUpdate={resumeUpdate}
            onCancelUpdate={cancelUpdate}
            onShowUpdateBar={() => setUpdateBarDismissedKey(null)}
            onStudioModel={(modelId) => applyModel(modelId)}
            activeModelId={state.chat.modelId}
            onOpenLaunchpad={() => setLaunchpadOpen(true)}
            collapsible={activeSkinPack?.sidebarCollapse === true || state.settings.workbenchSkin === "glass"}
          />
          <SidebarResizer skin={state.settings.workbenchSkin} />
          </>
        )}

        <main className="nd-main">
          {afterglow && afterglow.scene !== "still" && !state.settings.workbenchWallpaper ? (
            <AfterglowScene scene={afterglow.scene} motion={afterglow.motion} />
          ) : null}
          <div className={`nd-body${editorPaneFocus ? " nd-editor-focus" : ""}`}>
            <div className="nd-column" onPointerMove={afterglow?.motion && afterglow.glass > 0 ? (event) => {
              const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".composer-box") : null;
              if (!target) return;
              const bounds = target.getBoundingClientRect();
              target.style.setProperty("--afterglow-pointer-x", `${event.clientX - bounds.left}px`);
              target.style.setProperty("--afterglow-pointer-y", `${event.clientY - bounds.top}px`);
            } : undefined}>
              <div className="nd-topbar">
                <div className="nd-topbar-zone nd-topbar-zone--left">
                  {state.route !== "main" && (
                    <button
                      className={`icon-btn${ttySkin ? " tty-cmd" : ""}`}
                      title={ttySkin ? `:back — ${t("settings.back")}` : t("settings.back")}
                      aria-label={t("settings.back")}
                      onClick={() =>
                        dispatch({
                          type: "route",
                          route: state.route === "settings" ? state.settingsReturnRoute : "main",
                        })
                      }
                    >
                      {ttySkin ? <span className="tty-cmd-chip">:back</span> : <Icon name="arrowLeft" size={22} />}
                    </button>
                  )}
                  {!topbarHidden.leftPane && (
                    <button
                      type="button"
                      className={`icon-btn nd-pane-toggle${ttySkin ? " tty-cmd" : ""}`}
                      title={ttySkin ? `:pane — ${t("topbar.paneLeft")}` : t("topbar.paneLeft")}
                      aria-label={t("topbar.paneLeft")}
                      aria-pressed={state.settings.showSessionNav}
                      onClick={() => dispatch({ type: "toggleSidebar" })}
                    >
                      {ttySkin ? <span className="tty-cmd-chip">:pane</span> : <PaneSplitIcon size={22} side="left" />}
                    </button>
                  )}
                </div>
                {/* 标题保留（用户口径：标题还是要的），但不再靠一条实心顶栏将它“压”在正中心：
                    左右两区已收成悬浮胶囊，标题就在两枚胶囊之间居中，跟着留白带一起浮着。 */}
                <div className="nd-topbar-zone nd-topbar-zone--center">
                  <span className="nd-topbar-title">
                    {ttySkin && state.route === "main" && (
                      <span className="tty-ps1" aria-hidden="true">
                        ~ <b>session</b> ❯{" "}
                      </span>
                    )}
                    {state.route === "settings"
                      ? t("settings.title")
                      : state.route === "automation"
                        ? t("automation.title")
                        : state.route === "connectors" || state.route === "skills"
                          ? t("sidebar.nav.skillsTools")
                          : state.route === "experts"
                            ? t("sidebar.nav.experts")
                            : state.route === "workshop"
                              ? t("sidebar.nav.workshop")
                              : state.route === "usage"
                          ? t("usage.title")
                          : showSessionLoading
                            ? t("session.loading")
                            : selectedSession?.title ?? (inSession ? conversationTitle : t("app.name"))}
                  </span>
                </div>
                <div className="nd-topbar-zone nd-topbar-zone--right">
                  {/* 终端皮肤不渲染 :rename chip（用户要求移除）：重命名走侧栏入口。 */}
                {!topbarHidden.rename && !ttySkin && (
                    <button
                      type="button"
                      className={`icon-btn${ttySkin ? " tty-cmd" : ""}`}
                      title={ttySkin ? `:rename — ${t("topbar.rename")}` : t("topbar.rename")}
                      aria-label={t("topbar.rename")}
                      disabled={!selectedSession}
                      onClick={openTopbarRename}
                    >
                      {ttySkin ? <span className="tty-cmd-chip">:rename</span> : <Icon name="pencil" size={22} />}
                    </button>
                  )}
                  {/* 产物入口：和右栏是同一个栏位——点它就是把右栏切到「产物」页签，
                      不再另开浮层盖住聊天（通知中心也是这个路子）。 */}
                  <button
                    type="button"
                    className={`icon-btn${ttySkin ? " tty-cmd" : ""}`}
                    title={ttySkin ? `:artifacts — ${artifactsTitle}` : artifactsTitle}
                    aria-label={artifactsTitle}
                    aria-pressed={state.panelOpen && state.panelTab === "artifacts"}
                    onClick={() => {
                      const open = !(state.panelOpen && state.panelTab === "artifacts");
                      // 顶栏入口看的是「最新一轮」，清掉消息条上次留下的定位。
                      setArtifactFocusRunId(null);
                      dispatch({ type: "togglePanel", open, tab: "artifacts" });
                    }}
                  >
                    {ttySkin ? <span className="tty-cmd-chip">:artifacts</span> : <Icon name="artifacts" size={22} />}
                  </button>
                  {/* 「更多」只在真有按钮被设置隐藏时出现，默认不占位。 */}
                  {topbarMenuActions.length > 0 && !topbarHidden.more && (
                    <div className="nd-topbar-more" ref={topbarMoreRef}>
                      <button
                        type="button"
                        className={`icon-btn${ttySkin ? " tty-cmd" : ""}`}
                        title={ttySkin ? `:more — ${t("topbar.more")}` : t("topbar.more")}
                        aria-label={t("topbar.more")}
                        aria-haspopup="menu"
                        aria-expanded={topbarMoreOpen}
                        onClick={() => setTopbarMoreOpen((v) => !v)}
                      >
                        {ttySkin ? <span className="tty-cmd-chip">:more</span> : <Icon name="more" size={22} />}
                      </button>
                      {topbarMoreOpen && (
                        <div className="nd-topbar-more-pop" role="menu">
                          {topbarMenuActions.map((action) => (
                            <button
                              key={action.id}
                              type="button"
                              role="menuitem"
                              className="nd-topbar-more-item"
                              onClick={() => {
                                setTopbarMoreOpen(false);
                                action.run();
                              }}
                            >
                              <Icon name={action.icon} size={14} />
                              <span>{action.label}</span>
                            </button>
                          ))}
                          <button
                            type="button"
                            role="menuitem"
                            className="nd-topbar-more-item"
                            onClick={() => {
                              setTopbarMoreOpen(false);
                              dispatch({ type: "route", route: "settings" });
                            }}
                          >
                            <Icon name="settings" size={14} />
                            <span>{t("topbar.settings")}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {state.route === "main" && !topbarHidden.rightPane && (
                    <button
                      type="button"
                      className={`icon-btn nd-pane-toggle${ttySkin ? " tty-cmd" : ""}`}
                      title={ttySkin ? `:panel — ${t("panel.toggle")}` : t("panel.toggle")}
                      aria-label={t("panel.toggle")}
                      aria-pressed={state.panelOpen}
                      onClick={() => {
                        // 活动栏被 ✕ 隐藏时，这个按钮负责把它连带面板一起唤回来。
                        if (!state.settings.showActivityStrip) {
                          dispatch({ type: "toggleActivityStrip", open: true });
                          dispatch({ type: "togglePanel", open: true });
                        } else {
                          dispatch({ type: "togglePanel" });
                        }
                      }}
                    >
                      {ttySkin ? <span className="tty-cmd-chip">:panel</span> : <PaneSplitIcon size={22} side="right" />}
                    </button>
                  )}
                </div>
              </div>

              {topbarRename && (
                <TaskRenameDialog
                  initialTitle={topbarRename.initialTitle}
                  busy={topbarRenameBusy}
                  onClose={() => setTopbarRename(null)}
                  onSubmit={(title) => {
                    setTopbarRenameBusy(true);
                    void onRenameTask(topbarRename.run, title)
                      .then(() => setTopbarRename(null))
                      .finally(() => setTopbarRenameBusy(false));
                  }}
                />
              )}

              {/* Settings is a modal dialog, so the route it was opened from keeps
                  rendering behind the overlay (`settingsReturnRoute` is tracked by
                  the reducer and is never "settings" itself). */}
              {behindRoute === "connectors" ? (
                <ConnectorsView
                  focusName={state.hubFocus}
                  onFocusHandled={clearHubFocus}
                  onNotify={notify}
                  onNavigate={(route) => dispatch({ type: "route", route })}
                  onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
                  allowRules={state.settings.allowRules}
                  onSetTrust={(rule, trusted) => setMcpTrust(rule, trusted)}
                />
              ) : behindRoute === "skills" ? (
                <SkillsView
                  workspacePath={workspace?.path ?? null}
                  workspaces={skillSpaces}
                  onSetSkillBinding={(path, skills) =>
                    onWorkspaceToolDefaultsChange(path, { defaultSkills: skills })
                  }
                  focusName={state.hubFocus}
                  onFocusHandled={clearHubFocus}
                  onNotify={notify}
                  onNavigate={(route) => dispatch({ type: "route", route })}
                  onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
                />
              ) : behindRoute === "experts" ? (
                <ExpertsView onNotify={notify} />
              ) : behindRoute === "workshop" ? (
                <WorkshopView
                  onNotify={notify}
                  workbenchSkin={state.settings.workbenchSkin}
                  onApplySkin={applyWorkbenchSkin}
                />
              ) : behindRoute === "automation" ? (
                <AutomatedTasksView
                  onNotify={notify}
                  onPickWorkspace={pickWorkspacePath}
                  onRunNow={runScheduledJob}
                  jobsSyncNonce={automationJobsSyncNonce}
                  conversation={normalizeConversationState(state.chat.conversation)}
                  onHideRun={hideScheduledRun}
                  onReplay={replayScheduledRun}
                  onApprove={approve}
                  onDecidePlan={decidePlan}
                  composerModels={composerModelOptions}
                  composerModelId={state.chat.modelId}
                  composerSandboxScope={state.chat.sandboxScope}
                  composerChrome={{
                    mode: state.chat.mode,
                    memoryPolicy: state.chat.memoryPolicy,
                    tools: composerTools,
                    skills: composerSkills,
                    connectors: composerConnectors,
                    experts: composerExperts,
                    marketExperts: composerMarketExperts,
                    pickedFile,
                    onPickFile: () => dispatch({ type: "filePicker", open: true }),
                    onPasteAttach: workspace ? onPasteAttach : undefined,
                    onPasteAttachError,
                    onOpenAttachment: workspace ? openAttachment : undefined,
                    loadAttachmentPreview: workspace ? loadPreviewForWorkspace : undefined,
                    onMemoryPolicyChange: setMemoryPolicy,
                    onOpenMemorySettings: () =>
                      dispatch({ type: "route", route: "settings", settingsSection: "memory" }),
                    onInstallExpert: installComposerExpert,
                    onUploadSkill: () => void uploadSkillFromComposer(),
                    onUploadExpert: () => void uploadExpertFromComposer(),
                    onManageSkills: openSkillsPage,
                    onManageConnectors: openConnectorsPage,
                    onManageExperts: openExpertsPage,
                    onOpenSkillDetail: openSkillDetail,
                    onOpenConnectorDetail: openConnectorDetail,
                    onOpenExpertDetail: openExpertDetail,
                    onOpenSettings: () =>
                      dispatch({ type: "route", route: "settings", settingsSection: "model" }),
                    modelEfforts,
                    onModelEffortChange: setModelEffort,
                    modelContexts,
                    onModelContextChange: setModelContext,
                    globalEffort,
                    onGlobalEffortChange: changeGlobalEffort,
                  }}
                />
              ) : behindRoute === "usage" ? (
                <UsageView workspacePath={workspace?.path ?? null} onNotify={notify} />
              ) : showSessionLoading ? (
                <div className="session-loading" role="status">
                  <span className="spinner" aria-hidden />
                  <span>{t("session.loading")}</span>
                </div>
              ) : sessionLoadError ? (
                <div className="session-empty-recovery">
                  <h2>{t("session.empty.title")}</h2>
                  <p className="muted">{state.sessionView.error ?? t("session.empty.body")}</p>
                  <div className="session-empty-actions">
                    <button
                      type="button"
                      className="ant-btn ant-btn-primary"
                      onClick={() => {
                        const runId = state.sessionView.sessionRootRunId;
                        if (!runId) return;
                        void reloadSelectedSession(runId);
                      }}
                    >
                      {t("session.empty.retry")}
                    </button>
                    <button type="button" className="ant-btn" onClick={() => startNewSession()}>
                      {t("session.empty.newTask")}
                    </button>
                  </div>
                </div>
              ) : sessionHosted ? (
                // TEMPORARY: `<Profiler>` only wraps the chat pane so commit timings cover the timeline.
                <Profiler id="chat" onRender={probeCommit}>
                <ErrorBoundary resetKey={state.sessionView.sessionRootRunId ?? "draft"}>
                <SessionView
                  chat={state.chat}
                  showFloatToolRail={devMode && state.settings.showFloatToolRail}
                  onHideFloatToolRail={() => dispatch({ type: "toggleFloatToolRail", open: false })}
                  // 状态条右键→隐藏：和设置里那个开关同一份数据，不另存会话态。
                  onHideRunStatusBar={() =>
                    void saveSettings({ ...settingsRef.current, showRunStatusBar: false }, { silent: true })
                  }
                  showTurnNav={state.settings.showTurnNav}
                  {...composerUiFromSettings(state.settings)}
                  {...chatUiFromSettings(state.settings)}
                  planApproveAutoExecute={state.settings.planApproveAutoExecute}
                  selectedSessionRootRunId={state.sessionView.sessionRootRunId}
                  selectedSessionPrompt={state.sessionView.title ?? selectedSession?.prompt ?? null}
                  historyOpen={historyOpen}
                  pickedFile={pickedFile}
                  prefill={state.pendingPrompt}
                  picking={state.filePickerOpen}
                  onSend={send}
                  onModeChange={setMode}
                  onSandboxScopeChange={setSandboxScope}
                  memoryPolicy={state.chat.memoryPolicy}
                  onMemoryPolicyChange={setMemoryPolicy}
                  onToolSurfaceChange={setToolSurface}
                  onModelChange={setModel}
                  modelEfforts={modelEfforts}
                  onModelEffortChange={setModelEffort}
                  modelContexts={modelContexts}
                  onModelContextChange={setModelContext}
                  globalEffort={globalEffort}
                  onGlobalEffortChange={changeGlobalEffort}
                  onPickFile={() => dispatch({ type: "filePicker", open: true })}
                  onPasteAttach={workspace ? onPasteAttach : undefined}
                  onPasteAttachError={onPasteAttachError}
                  onOpenAttachment={workspace ? openAttachment : undefined}
                  loadAttachmentPreview={workspace ? loadPreviewForWorkspace : undefined}
                  onNewSession={() => startNewSession()}
                  onOpenSettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "model" })
                  }
                  onOpenMemorySettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "memory" })
                  }
                  skills={composerSkills}
                  connectors={composerConnectors}
                  experts={composerExperts}
                  marketExperts={composerMarketExperts}
                  onManageSkills={openSkillsPage}
                  onUploadSkill={() => void uploadSkillFromComposer()}
                  onManageConnectors={openConnectorsPage}
                  onInstallExpert={installComposerExpert}
                  onUploadExpert={() => void uploadExpertFromComposer()}
                  onManageExperts={openExpertsPage}
                  onOpenSkillDetail={openSkillDetail}
                  onOpenConnectorDetail={openConnectorDetail}
                  onOpenExpertDetail={openExpertDetail}
                  toolDefaultsKey={toolDefaultsKey}
                  defaultSkills={composerTools.skills}
                  defaultConnectors={composerTools.connectors}
                  defaultExperts={composerTools.experts}
                  onToolDefaultsChange={persistSessionToolDefaults}
                  onApprove={approve}
                  onDecidePlan={decidePlan}
                  onOpenPlan={openPlanDoc}
                  onDecideQuestions={decideQuestions}
                  onDecideModeSwitch={decideModeSwitch}
                  onOpenDiff={openDiff}
                  onOpenFile={openFile}
                  onOpenRunReview={openRunReview}
                  onOpenArtifactsPanel={openArtifactsPanel}
                  artifactsPanelRunId={artifactPanelRunId}
                  onOpenRun={openRunById}
                  onOpenSubagentRun={openSubagentRun}
                  onCloseSubagentRun={closeSubagentRun}
                  onRestoreCheckpoint={restoreCheckpoint}
                  onViewCompactionArchive={(compactionId) => {
                    dispatch({ type: "chat", action: { type: "compactionArchiveRequested", compactionId } });
                    post({ type: "requestCompactionArchive", compactionId });
                  }}
                  onCompactionArchiveClosed={() =>
                    dispatch({ type: "chat", action: { type: "compactionArchiveClosed" } })
                  }
                  onRestartDaemon={() => post({ type: "restartDaemon" })}
                  onReconnect={() => post({ type: "reconnect" })}
                  onCancel={(runId) => post({ type: "cancelRun", runId })}
                  onParallelQueueStart={(id) => post({ type: "parallelQueueStart", id })}
                  onParallelQueueRemove={(id) => post({ type: "parallelQueueRemove", id })}
                  onParallelQueueUpdate={(id, prompt) => post({ type: "parallelQueueUpdate", id, prompt })}
                  onCancelTool={cancelTool}
                  onCloseHistory={() => setHistoryOpen(false)}
                  onRefreshHistory={() => post({ type: "requestHistory" })}
                  onReplay={(runId) => {
                    post({ type: "replayRun", runId });
                  }}
                  onContinue={(runId) => {
                    post({ type: "continueFrom", runId });
                    setHistoryOpen(false);
                  }}
                  onForkRun={(runId, opts) => {
                    post({ type: "forkRun", runId, worktree: opts?.worktree === true });
                    setHistoryOpen(false);
                  }}
                  forkWorktreeAvailable={forkWorktreeAvailable}
                  onContinueWorking={continueWorking}
                  onToggleCheckpoints={(runId, open) => {
                    if (open) {
                      dispatch({ type: "chat", action: { type: "checkpointsRequested", runId } });
                      post({ type: "requestCheckpoints", runId });
                    } else {
                      dispatch({ type: "chat", action: { type: "checkpointsCollapsed", runId } });
                    }
                  }}
                />
                </ErrorBoundary>
                </Profiler>
              ) : (
                <HomeView
                  workspace={workspace}
                  ttySkin={state.settings.workbenchSkin === "terminal"}
                  {...composerUiFromSettings(state.settings)}
                  mode={state.chat.mode}
                  sandboxScope={state.chat.sandboxScope}
                  toolSurface={state.chat.toolSurface}
                  modelId={state.chat.modelId}
                  models={composerModelOptions}
                  editor={isSessionDraft(state.sessionView) ? EMPTY_EDITOR_CONTEXT : state.chat.editor}
                  parentRunId={state.chat.parentRunId}
                  disabled={state.chat.sending}
                  connected={state.chat.connection?.status === "connected"}
                  connectionStatus={state.chat.connection?.status ?? null}
                  picking={state.filePickerOpen}
                  pickedFile={pickedFile}
                  prefill={state.pendingPrompt}
                  onSend={send}
                  onModeChange={setMode}
                  onSandboxScopeChange={setSandboxScope}
                  memoryPolicy={state.chat.memoryPolicy}
                  onMemoryPolicyChange={setMemoryPolicy}
                  onToolSurfaceChange={setToolSurface}
                  onModelChange={setModel}
                  modelEfforts={modelEfforts}
                  onModelEffortChange={setModelEffort}
                  modelContexts={modelContexts}
                  onModelContextChange={setModelContext}
                  globalEffort={globalEffort}
                  onGlobalEffortChange={changeGlobalEffort}
                  onPickFile={() => dispatch({ type: "filePicker", open: true })}
                  onPasteAttach={workspace ? onPasteAttach : undefined}
                  onPasteAttachError={onPasteAttachError}
                  onOpenAttachment={workspace ? openAttachment : undefined}
                  loadAttachmentPreview={workspace ? loadPreviewForWorkspace : undefined}
                  onNewSession={() => startNewSession()}
                  onOpenSettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "model" })
                  }
                  onOpenMemorySettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "memory" })
                  }
                  onPickWorkspace={() => void pickWorkspace()}
                  skills={composerSkills}
                  connectors={composerConnectors}
                  experts={composerExperts}
                  marketExperts={composerMarketExperts}
                  onManageSkills={openSkillsPage}
                  onUploadSkill={() => void uploadSkillFromComposer()}
                  onManageConnectors={openConnectorsPage}
                  onInstallExpert={installComposerExpert}
                  onUploadExpert={() => void uploadExpertFromComposer()}
                  onManageExperts={openExpertsPage}
                  onOpenSkillDetail={openSkillDetail}
                  onOpenConnectorDetail={openConnectorDetail}
                  onOpenExpertDetail={openExpertDetail}
                  toolDefaultsKey={toolDefaultsKey}
                  defaultSkills={composerTools.skills}
                  defaultConnectors={composerTools.connectors}
                  defaultExperts={composerTools.experts}
                  onToolDefaultsChange={persistSessionToolDefaults}
                />
              )}

              {state.route === "main" && state.drawerOpen && (
                <PanelDrawer
                  tab={state.drawerTab}
                  height={state.drawerHeight}
                  workspaceKey={workspace?.path ?? ""}
                  onTab={(tab) => dispatch({ type: "toggleDrawer", tab })}
                  onHeight={(height) => dispatch({ type: "drawerHeight", height })}
                  onClose={() => dispatch({ type: "toggleDrawer", open: false })}
                  onError={onPanelError}
                  onNotify={(message) => notify("info", message)}
                />
              )}
            </div>

            {state.panelOpen && (
              <PanelView
                tab={state.panelTab}
                docs={state.docs}
                activeDocId={state.activeDocId}
                onSubmitPrompt={(text) => {
                  void send(text, state.chat.mode, state.chat.modelId, {
                    attachActiveFile: false,
                    attachSelection: false,
                  }).then((ok) => {
                    if (!ok) dispatch({ type: "prefillPrompt", text });
                  });
                }}
                theme={theme}
                workspaceKey={workspace?.path ?? ""}
                tabCompletion={state.settings.tabCompletion}
                treeOpen={state.settings.panelFileTreeOpen}
                onTreeOpen={(open) =>
                  void saveSettings({ ...settingsRef.current, panelFileTreeOpen: open }, { silent: true })
                }
                onEditorContext={pushEditorContext}
                onDrawerTab={(tab) => dispatch({ type: "toggleDrawer", tab })}
                onClose={() => dispatch({ type: "togglePanel", open: false })}
                onActivateDoc={(id) => dispatch({ type: "activateDoc", id })}
                onCloseDoc={(id) => dispatch({ type: "closeDoc", id })}
                onOpenFile={openFile}
                onAttach={attachPath}
                onError={onPanelError}
                onNotify={(message) => notify("info", message)}
                onDecidePlan={decidePlan}
                onUpdatePlanDocDraft={(id, draftMarkdown) => dispatch({ type: "updatePlanDocDraft", id, draftMarkdown })}
                onSetPlanDocEditing={(id, editing) => dispatch({ type: "setPlanDocEditing", id, editing })}
                runs={topbarArtifactRuns}
                currentRun={artifactPanelRun}
                mediaSrc={studioMediaUrl}
                onPreviewArtifact={previewRunArtifact}
                onRevealPath={revealWorkspacePath}
                onOpenDiffFile={openFileInDiff}
                onOpenRunReview={openRunReview}
                onOpenInBrowser={openArtifactInBrowser}
                onFileInfo={readArtifactInfo}
                onResolvePath={resolveArtifactPath}
                onSaveImage={saveArtifactImage}
                onLocateRun={locateArtifactRun}
                onOpenSubagent={openSubagentRun}
                onOpenPlan={openArtifactPlan}
              />
            )}

            {/* 产物预览层放在右栅外面：面板会被拖宽、会被收起，弹层不该跟着它的布局走。
                媒体直接播，md 排版、html 渲染、pdf 翻页，源码尤文本——都在同一层里。 */}
            {previewArtifact && (
              <ArtifactPreviewDialog
                item={previewArtifact}
                mediaSrc={studioMediaUrl}
                loadText={readArtifactText}
                onOpenFile={(path: string) => {
                  setPreviewArtifact(null);
                  openFile(path);
                }}
                onRevealPath={revealWorkspacePath}
                onOpenInBrowser={openArtifactInBrowser}
                onClose={() => setPreviewArtifact(null)}
              />
            )}

            {/* The activity bar is permanent chrome: it stays docked to the window edge
                even with the tool window collapsed, and every button toggles its own
                window (same icon again = collapse). ✕ hides the bar itself; the View
                menu's 「工具活动栏」 toggle brings it back — and the `···TOOLS` pill it
                leaves behind is the in-place way back. */}
            {(() => {
              const stripProps = {
                tab: state.panelTab,
                panelOpen: state.panelOpen,
                drawerTab: state.drawerOpen ? state.drawerTab : null,
                onTab: (tab: Parameters<React.ComponentProps<typeof PanelStrip>["onTab"]>[0]) => {
                  const collapse = state.panelOpen && state.panelTab === tab;
                  dispatch({ type: "togglePanel", open: !collapse, tab });
                },
                onDrawerTab: (tab: Parameters<React.ComponentProps<typeof PanelStrip>["onDrawerTab"]>[0]) =>
                  dispatch({ type: "toggleDrawer", tab }),
                onCollapseAll: () => {
                  dispatch({ type: "togglePanel", open: false });
                  dispatch({ type: "toggleDrawer", open: false });
                  dispatch({ type: "toggleActivityStrip", open: false });
                },
                // 活动栏末尾的插头按钮：开合窗口层的插件工具条。
                pluginOpen: pluginTrayOpen,
                onPluginToggle: () => setPluginTrayOpen((v) => !v),
              };
              // terminal 皮肤：撕离活动栏（默认浮起成胶囊 / :rail 隐藏唤回）。
              if (ttySkin) {
                return state.settings.showActivityStrip ? <TtyFloatRail {...stripProps} /> : null;
              }
              if (afterglow?.dock === false) return null;
              // default 皮肤：与终端工具栏同一套手感（拖 grip 撕离 / ✕ 收成 `···TOOLS` 胶囊 /
              // 点胶囊在那一侧展开 / 双击吸回右缘），差别只在默认吸附右缘、配色走 nd token。
              return (
                <FloatRail
                  variant="nd"
                  store={ndRailStore}
                  visible={state.settings.showActivityStrip}
                  pillWhenHidden
                  onRestore={() => dispatch({ type: "toggleActivityStrip", open: true })}
                  /* 收起态弧上的工具球：直接开对应的工具窗口，不必先把整条轨展开。 */
                  onTool={(item) =>
                    item.kind === "panel" ? stripProps.onTab(item.id) : stripProps.onDrawerTab(item.id)
                  }
                >
                  <PanelStrip {...stripProps} />
                </FloatRail>
              );
            })()}
          </div>
        </main>
        </div>

        {/* 插件中心：活动栏底部那颗插头按钮点开的弹框（左列表 / 右设置），挂窗口层，活动栏收起也不跟着消失。 */}
        <PluginCenter
          open={pluginTrayOpen}
          onClose={() => setPluginTrayOpen(false)}
          onManage={() => {
            setPluginTrayOpen(false);
            dispatch({ type: "route", route: "workshop" });
          }}
        />

        {/* 右下角悬浮任务胶囊：跨面板/后台 git 长操作的反馈，绝对定位、不参与布局。 */}
        <TaskDock />
        {/* 右下角持久错误通知（IDEA 气泡式）：失败不随 toast 消失，可展开详情、逐条关闭。
            关闭 = 标记已读，历史还在右侧通知中心（铃铛图标）。 */}
        <NotificationStack />
        {/* ⋮ → 「在窗口中打开」：同一个通知中心浮成独立窗口（IDEA 的 View Mode → Window）。 */}
        <NotificationWindow />

        {/* 右下角审批浮窗：挂在 `main` 之外、不按路由/会话过滤，所以任何菜单（新建任务、
            智能体、技能、设置）都能看到全部待审批；与错误通知同层（z-index 2147483000）。 */}
        <ApprovalDock
          dockStyle={state.settings.approvalDockStyle}
          items={globalAttention}
          onApprove={approve}
          onDecidePlan={decidePlan}
          onDecideQuestions={decideQuestions}
          onDecideModeSwitch={decideModeSwitch}
          onOpenPlan={openPlanDoc}
          onLocate={locateApproval}
        />

        {findOpenNonce > 0 && <FindBar key={findOpenNonce} onClose={() => setFindOpenNonce(0)} />}

        {/* 磁贴面板：开关在 App（入口是侧栏头 logo），切到设置页就收起。 */}
        <Launchpad
          clients={launchpadClients}
          open={launchpadOpen && state.route !== "settings"}
          onOpenChange={setLaunchpadOpen}
          /* 侧栏没有品牌位可挂（皮肤侧栏或侧栏收起）时，回落内置悬浮触发按钮。 */
          showTrigger={SkinSidebar !== Sidebar || !state.settings.showSessionNav}
          onShow={loadLaunchpadClients}
          onOpenStandalone={(client) =>
            void invoke("plugins:openStandalone", {
              id: client.pluginId,
              standaloneId: client.standaloneId,
            }).catch((e) => notify("error", e instanceof Error ? e.message : String(e)))
          }
          onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
        />

        {state.route === "settings" && (
          <SettingsDialog
            key={state.settingsSection ?? "general"}
            initialSection={state.settingsSection ?? "general"}
            settings={state.settings}
            settingsReady={settingsReady}
            onSave={(s) => void saveSettings(s)}
            onClose={() => dispatch({ type: "route", route: state.settingsReturnRoute })}
            onNotify={notify}
            archive={{
              runs: sidebarRuns,
              archivedTaskIdsByPath: state.workspace?.archivedTaskIdsByPath,
              onUnarchive: (run) => onToggleArchiveTask(run, false),
              onDismiss: (run) => void dismissRun(run),
              onOpen: (run) => {
                dispatch({ type: "route", route: "main" });
                void openRun(run);
              },
            }}
          />
        )}

        {desktopPermModal && (
          <DesktopPermissionsModal
            initialStatus={desktopPermModal}
            onClose={() => setDesktopPermModal(null)}
            onNotify={notify}
          />
        )}

        {skinPopOpen && state.route !== "settings" && (
          <SkinQuickPopover
            settings={state.settings}
            onCommit={(patch) => {
              if (!settingsReady) return;
              void saveSettings({ ...state.settings, ...patch }, { silent: true });
            }}
            onClose={() => setSkinPopOpen(false)}
            onOpenSettings={() => {
              setSkinPopOpen(false);
              dispatch({ type: "route", route: "settings", settingsSection: "skin" });
            }}
          />
        )}

        {appearPopOpen && state.route !== "settings" && (
          <AppearanceQuickPopover
            settings={state.settings}
            onCommit={(patch) => {
              if (!settingsReady) return;
              void saveSettings({ ...state.settings, ...patch }, { silent: true });
            }}
            // 拖滑杆时先本地改 CSS 变量（零 IPC、当帧生效），松手/防抖后才落盘。
            onPreview={(patch) => applyTypography({ ...state.settings, ...patch })}
            onClose={() => setAppearPopOpen(false)}
            onOpenSettings={() => {
              setAppearPopOpen(false);
              dispatch({ type: "route", route: "settings", settingsSection: "appearance" });
            }}
          />
        )}

        {/* IDEA 风格的单文件 diff 弹框：窗口内已没有调用者（会话与 git 都走下面的审查弹框），
            保留挂载只为 `scripts/ui-capture-*diff*.cjs` 那套截图探针还能 `bus.openGlobalDiff`。 */}
        <GlobalDiffDialog />

        {/* 「审查变更」弹框：与右侧变更面板同一个 `RunReviewView`，只换落点。 */}
        <GlobalRunReviewDialog onOpenFile={openFile} />

        {/* `confirmDialog(...)` 的落点；替掉原生 window.confirm 的白框。 */}
        <GlobalConfirmDialog />

        {/* One file-path context menu for the whole window: deep activity-stream rows
            (Think / Explore / Write) open it through the bus. */}
        <GlobalFilePathMenu />

        {dismissConfirm && (
          <ConfirmDialog
            title={t("sidebar.tasks.delete")}
            danger
            busy={dismissBusy}
            onConfirm={() => void executeDismissRun()}
            onClose={() => {
              if (!dismissBusy) setDismissConfirm(null);
            }}
          />
        )}
        {state.filePickerOpen && <FilePicker onPick={applyPick} onClose={() => dispatch({ type: "filePicker", open: false })} />}
        {state.paletteOpen && (
          <CommandPalette
            commands={commands}
            workspaces={state.workspace?.recent ?? []}
            runs={sidebarRuns}
            onOpenWorkspace={(p) => void openWorkspace(p)}
            onOpenRun={(run) => void openRun(run)}
            onOpenEditor={(path, opts) => openEditorFromSidebar(path, opts)}
            onClose={() => dispatch({ type: "palette", open: false })}
          />
        )}
        {inlineEditOpen && (
          <InlineEditDialog
            onClose={() => setInlineEditOpen(false)}
            onSubmit={(instruction) => {
              setInlineEditOpen(false);
              post({ type: "inlineEdit", instruction });
            }}
          />
        )}
        {sendGate.gate && (
          <ModelUnresolvedDialog
            onPick={(modelId) => {
              setModel(modelId);
              sendGate.decide({ kind: "model", modelId });
            }}
            onClose={() => sendGate.decide({ kind: "cancel" })}
          />
        )}
        {contactOpen && (
          <ContactUsDialog
            onClose={() => setContactOpen(false)}
            onCopied={() => notify("info", i18n.t("toast.copied"))}
          />
        )}
        {checkUpdateOpen && (
          <CheckUpdateDialog
            currentVersion={appVersion ?? "-"}
            updater={state.updater}
            onCheck={() => invoke("updater:check", {})}
            onDownload={downloadUpdate}
            onInstall={() => void installUpdate()}
            onClose={() => setCheckUpdateOpen(false)}
          />
        )}
        {webPreview && <WebPreviewDialog key={webPreview.id} {...webPreview} onClose={closeWebPreview} />}
        {keybindingsOpen && (
          <KeyboardShortcutsDialog
            devMode={devMode}
            showOpenAgent={false}
            onClose={() => setKeybindingsOpen(false)}
          />
        )}
        {state.toast && (
          <div className={`nd-toast ${state.toast.level === "error" ? "error" : ""}`} role="status">
            {state.toast.message}
          </div>
        )}
        {/* 插件安装进度：job 状态在 install-job-store 里，即使工坊视图被切走也常驻。 */}
        <InstallJobOverlays />
      </div>
      </ComposerFoldersProvider>
      </ComposerHiddenContext.Provider>
      </UiStyleProvider>
      </MarkdownRendererProvider>
      </WebviewI18nProvider>
    </I18nContext.Provider>
  );
}

/**
 * 顶栏分栏符号：拖边圆角方框 + 一条竖分隔线，按 `side` 镜像 ——
 * 左端图标分隔线偏左（窄栏在左），右端偏右（窄栏在右），一眼能看出管哪一侧。
 */
function PaneSplitIcon({ size, side }: { size: number; side: "left" | "right" }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinejoin="round"
    >
      <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="3.2" />
      <path d={side === "left" ? "M6.2 2.6v10.8" : "M9.8 2.6v10.8"} />
    </svg>
  );
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
