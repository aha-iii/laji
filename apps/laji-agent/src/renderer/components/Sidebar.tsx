// Left rail: spaces with nested tasks, primary nav, profile footer.
// New tasks are created per space via the row "+" button. Space order is manual (drag).

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";

import { AppLogo } from "@nerve-ext/webview/components/AppLogo";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ConnectionState } from "@laji/client-core/shared/model";

import type { UpdaterStatus, WorkspaceState } from "../../shared/desktop-messages";
import { formatProfileDisplayName, profileInitials, profilePlanLabel } from "../../shared/profile";
import type { SessionView } from "../../shared/session-view";
import { isSessionDraft } from "../../shared/session-view";
import {
  type RunListEntry,
  buildWorkspaceTaskTree,
  isRunArchived,
  relativeTime,
  resolveSessionRoot,
  sameWorkspace,
  sessionTaskRuns,
  sidebarTaskTitle,
  workspaceKey,
} from "../../shared/run-list";
import type { DesktopSettings } from "../../shared/settings";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { spaceLabel } from "../workspace-label";
import type { OpenEditorOptions } from "../hooks/useEditorWindows";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { buildSpaceMenuItems, buildTaskMenuItems } from "./task-menu";
import { TaskRenameDialog } from "./TaskRenameDialog";
import { SpaceFolderIcon } from "./SpaceFolderIcon";
import { WorkspaceAddPopover } from "./WorkspaceAddPopover";

const SPACE_TASKS_ANIM_MS = 260;
/** 每个空间默认露几条会话；「查看更多」每次再加一批。 */
const SPACE_SESSIONS_INITIAL = 3;

/** 空间区页签：只换这一段列表的取数口径，空间树本身不动。 */
type SpaceTab = "spaces" | "running" | "recent";

const SPACE_TABS: readonly { key: SpaceTab; label: MessageKey }[] = [
  { key: "spaces", label: "sidebar.spaces.tab.spaces" },
  { key: "running", label: "sidebar.spaces.tab.running" },
  { key: "recent", label: "sidebar.spaces.tab.recent" },
];

/** 「最近」铺满这么多条就够，再多回空间树里按空间翻。 */
const SPACE_FLAT_LIMIT = 20;

/** 还在跑、或等着她回话的会话算「运行中」。 */
function isLiveSession(status: string): boolean {
  return status === "executing" || status === "created" || status === "awaiting";
}

/**
 * 扁平列表排序：一律按会话内最新一轮 run 的创建时间倒序 —— 与空间树、命令面板同口径。
 * 运行状态不参与排序：刚续聊过的会话自然就在最上面，长跑但没新消息的会话
 * 回到它那一轮本该在的位置，不会因为有蓝点就锁在顶部。
 */
function byRecentActivity(a: RunListEntry, b: RunListEntry): number {
  return (b.latestActivityAtMs ?? b.createdAtMs) - (a.latestActivityAtMs ?? a.createdAtMs);
}
const SPACE_SESSIONS_BATCH = 10;

/**
 * 收起一批行时，被删掉的内容都在触发按钮上方，若不补偿滚动，按钮下方的一切会整体上跳，
 * 光标不动却落到了别的行上。这里在收起前后测量同一个「查看更多 / 收起」行的屏幕位置，
 * 用侧栏的 scrollTop 把差值补回去：视觉上是上方收起，下方原地不动。
 */
function collapseKeepingAnchor(rowEl: HTMLElement | null, apply: () => void): void {
  const scroller = rowEl?.closest<HTMLElement>(".nd-sidebar-scroll") ?? null;
  const before = rowEl?.getBoundingClientRect().top;
  flushSync(apply);
  if (!rowEl || !scroller || before === undefined) return;
  const delta = rowEl.getBoundingClientRect().top - before;
  if (delta !== 0) scroller.scrollTop += delta;
}

interface Props {
  workspace: WorkspaceState | null;
  runs: RunListEntry[] | null;
  runsError: string | null;
  activeRunId: string | null;
  /** 命令面板等入口请求把某条会话滚进可视区；`n` 递增触发一次新的定位。 */
  revealRequest?: { runId: string; n: number } | null;
  onRevealDone?(): void;
  /** Main chat route + blank/new-task composer (not an opened sidebar session). */
  sessionView: SessionView;
  route: "main" | "settings" | "connectors" | "usage" | "skills" | "experts" | "workshop" | "automation";
  settings: DesktopSettings;
  connection: ConnectionState | null;
  onWorkspaceNewTask(path: string): void;
  onWorkspaceToolDefaultsChange(path: string, patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  onStartNewTask(): void;
  onSearch(): void;
  onNavigate(
    route: "main" | "settings" | "connectors" | "usage" | "skills" | "experts" | "workshop" | "automation",
  ): void;
  onOpenRun(run: RunListEntry): void | Promise<void>;
  onDismissRun(run: RunListEntry): void;
  onOpenWorkspace(path: string): void;
  onRemoveWorkspace(path: string): void;
  onReorderWorkspaces(paths: string[]): void;
  onPickWorkspace(): void;
  onOpenEditor(path: string, opts?: OpenEditorOptions): void;
  /** Show a space root in the OS file manager (Explorer / Finder). */
  onRevealInFolder?(path: string): void;
  onOpenWorktreeInEditor?(run: RunListEntry): void;
  onRenameTask(run: RunListEntry, title: string): void | Promise<void>;
  onTogglePinTask(run: RunListEntry, pinned: boolean): void | Promise<void>;
  /** 归档 / 取消归档：归档的会话离开列表，收到侧栏底部的「已归档」分组里。 */
  onToggleArchiveTask(run: RunListEntry, archived: boolean): void | Promise<void>;
  onShareTask(run: RunListEntry): void | Promise<void>;
  onComingSoon(feature: string): void;
  onDaemonClick(): void;
  /** Auto-update status pushed by main (`state.updater`); null before the first check. */
  updater?: UpdaterStatus | null;
  /** The user closed the sidebar update bar for the version currently offered. */
  updateBarDismissed?: boolean;
  onDismissUpdateBar?(): void;
  /** 点「下载」才开始拉包：主进程 autoDownload 为 false。 */
  onDownloadUpdate?(): void;
  /** 下载中按「暂停」：中断字节流，已下的块留着。 */
  onPauseUpdate?(): void;
  /** 暂停后按「继续下载」：从断点接着下。 */
  onResumeUpdate?(): void;
  /** 暂停后按「取消」：丢掉半成品，回到发现新版本。 */
  onCancelUpdate?(): void;
  /** 点胶囊：把被 × 收起的那条重新展开。 */
  onShowUpdateBar?(): void;
  onInstallUpdate?(): void;
  /**
   * 造梦AI（工作室皮肤）选中的模型：完整 modelId（含 `profile:` 前缀）。
   * 皮肤卸载时会传回进入前的选择，所以主 Agent 那边不会被带走。
   */
  onStudioModel?(modelId: string): void;
  /** 当前会话的模型 modelId（造梦AI 皮肤用它在进入/退出时做快照）。 */
  activeModelId?: string;
  /** 点侧栏头的产品 logo 展开 Launchpad（磁贴面板）。 */
  onOpenLaunchpad?(): void;
  /**
   * 侧栏可折叠（皮肤包 skin.json `sidebarCollapse: true` 时由壳层打开）：
   * 收起态只剩图标轨，点品牌位展开，展开态头部右侧出收起键。
   * 不传 = 旧行为（宽度固定、品牌位始终开 Launchpad）。
   */
  collapsible?: boolean;
}

type ContextTarget =
  | { kind: "space"; path: string; name: string; inRecents: boolean; kind2: string }
  | { kind: "task"; run: RunListEntry };

/** 字节数 → 「258 MB」；未知返回空串（界面就不显示这一格）。 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** 下载速度 → 「121 KB/s」；0 表示还没拿到首个 tick。 */
function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  const kb = bytesPerSecond / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB/s` : `${Math.round(kb)} KB/s`;
}

/** 剩余时间 → 「35 分钟」；总量或速度未知时返回 null。 */
function formatEta(remainingBytes: number, bytesPerSecond: number): string | null {
  if (bytesPerSecond <= 0 || remainingBytes <= 0) return null;
  const sec = Math.ceil(remainingBytes / bytesPerSecond);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

export function Sidebar(props: Props) {
  const t = useT();
  /** 能抬出那条的五个状态：发现新版本 / 下载中 / 已暂停 / 已就绪 / 失败。 */
  const update =
    props.updater &&
    (props.updater.state === "available" ||
      props.updater.state === "downloading" ||
      props.updater.state === "paused" ||
      props.updater.state === "downloaded" ||
      props.updater.state === "error")
      ? props.updater
      : null;
  const updateVersion = update && "version" in update ? update.version : null;
  // 失败态也能收起：网络一直不通时这条否则永远关不掉。重试入口仍在
  // 帮助 → 检查更新；下一次失败会换新 key 重新冒出来。
  const showUpdateBar = update !== null && !props.updateBarDismissed;
  /**
   * 可折叠侧栏：收起状态存 localStorage（默认收起，展开过才记 "0"）。
   * 只有 `collapsible` 皮肤读它，其余皮肤即使存着也不进 class。
   */
  const canCollapse = props.collapsible === true;
  const [sideCollapsed, setSideCollapsed] = useState(
    () => window.localStorage.getItem("nd.sidebar-collapsed.v1") !== "0",
  );
  const collapsed = canCollapse && sideCollapsed;
  const applyCollapsed = (v: boolean) => {
    setSideCollapsed(v);
    try {
      window.localStorage.setItem("nd.sidebar-collapsed.v1", v ? "1" : "0");
    } catch {
      /* 隐私模式写不进去：本次会话内仍然生效 */
    }
  };
  const [osUser, setOsUser] = useState("");
  const [appVersion, setAppVersion] = useState<string | null>(null);

  useEffect(() => {
    void invoke("app:info", {})
      .then((info) => setAppVersion(info.version))
      .catch(() => {
        /* version display is cosmetic — ignore */
      });
  }, []);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropPath, setDropPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [renameTask, setRenameTask] = useState<{ run: RunListEntry; initialTitle: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [addMenu, setAddMenu] = useState<{ x: number; y: number; path: string; name: string } | null>(null);
  /** 每个空间当前露出的会话条数；缺省 = SPACE_SESSIONS_INITIAL。 */
  const [sessionLimitByPath, setSessionLimitByPath] = useState<Record<string, number>>({});
  /** 空间区页签：空间 / 运行中 / 最近。 */
  const [spaceTab, setSpaceTab] = useState<SpaceTab>("spaces");
  /** Paths whose task tree is collapsed (default: expanded when tasks exist). */
  const [collapsedSpaces, setCollapsedSpaces] = useState<Set<string>>(() => new Set());
  const [collapsingSpaces, setCollapsingSpaces] = useState<Set<string>>(() => new Set());
  const current = props.workspace?.current ?? null;
  const sessionRuns = useMemo(() => sessionTaskRuns(props.runs ?? []), [props.runs]);

  /**
   * fork 出来的会话行 → 它复制自哪个会话行。`forkFromRunId` 指向源会话里被 fork 的
   * 那一轮，可能是中间轮次，所以要沿 parent 链解析回会话根才能对上侧栏那一行。
   */
  const forkSources = useMemo(() => {
    const byId = new Map((props.runs ?? []).map((r) => [r.runId, r]));
    const rows = new Map(sessionRuns.map((r) => [r.runId, r]));
    const out = new Map<string, RunListEntry>();
    for (const row of sessionRuns) {
      const anchor = row.forkFromRunId;
      if (!anchor) continue;
      const base = byId.get(anchor);
      const root = base ? resolveSessionRoot(base.runId, base.parentRunId, byId) : anchor;
      const source = rows.get(root);
      if (source && source.runId !== row.runId) out.set(row.runId, source);
    }
    return out;
  }, [props.runs, sessionRuns]);

  /** 行节点表：打开源会话后要把它滚进可视区 —— 只靠 activeRunId 高亮，人看不到落点在哪。 */
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  const revealRow = useCallback((runId: string) => {
    const el = rowRefs.current.get(runId);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("nd-row-reveal");
    window.setTimeout(() => el.classList.remove("nd-row-reveal"), 1400);
  }, []);

  /**
   * 打开 fork 的源会话：先切过去，等列表重绘完再滚动定位 —— 切换会触发一次
   * history 刷新，立刻滚会滚在即将被替换的旧节点上。
   */
  const openForkSource = useCallback(
    (source: RunListEntry) => {
      void Promise.resolve(props.onOpenRun(source));
      window.setTimeout(() => revealRow(source.runId), 120);
    },
    [props, revealRow],
  );
  const pinnedTaskIdsByPath = props.workspace?.pinnedTaskIdsByPath ?? {};
  const archivedTaskIdsByPath = props.workspace?.archivedTaskIdsByPath ?? {};
  const isTaskPinned = useCallback(
    (run: RunListEntry): boolean => {
      for (const [root, ids] of Object.entries(pinnedTaskIdsByPath)) {
        if (!sameWorkspace(root, run.workspaceRoot)) continue;
        return ids.includes(run.runId);
      }
      return false;
    },
    [pinnedTaskIdsByPath],
  );
  const isTaskArchived = useCallback(
    (run: RunListEntry): boolean => isRunArchived(run, archivedTaskIdsByPath),
    [archivedTaskIdsByPath],
  );
  /** 空间树与两个扇平页签都只看未归档会话；归档的行统一收到下方分组。 */
  const listedSessions = useMemo(
    () => sessionRuns.filter((run) => run.isDraft || !isTaskArchived(run)),
    [sessionRuns, isTaskArchived],
  );
  const archivedSessions = useMemo(
    () => sessionRuns.filter((run) => !run.isDraft && isTaskArchived(run)).sort(byRecentActivity),
    [sessionRuns, isTaskArchived],
  );
  /** 「已归档」分组默认收起；当前打开的会话被归档时自动展开，否则点开它的人找不到行。 */
  const [archivedOpen, setArchivedOpen] = useState(false);
  const archivedExpanded = archivedOpen || archivedSessions.some((run) => run.runId === props.activeRunId);
  const spaceTree = useMemo(
    () => buildWorkspaceTaskTree(props.workspace?.recent ?? [], listedSessions, pinnedTaskIdsByPath),
    [props.workspace?.recent, listedSessions, pinnedTaskIdsByPath],
  );
  /** 扁平页签的两份取数：运行中只留活的，「最近」全量按活动时间倒序。 */
  const liveSessions = useMemo(
    () => listedSessions.filter((run) => !run.isDraft && isLiveSession(run.status)).sort(byRecentActivity),
    [listedSessions],
  );
  const recentSessions = useMemo(
    () => listedSessions.filter((run) => !run.isDraft).sort(byRecentActivity),
    [listedSessions],
  );
  const flatSessions = spaceTab === "running" ? liveSessions : recentSessions;

  /**
   * 命令面板选中会话后的定位：只靠高亮人找不到落点 —— 行可能在折叠的空间里、
   * 在默认露出条数之外、或停在别的页签。目标行在当前扁平页签里就原地滚动，
   * 不把人拽回空间页签；否则切回空间页签、展开所属空间，等列表重绘后再滚动。
   */
  useEffect(() => {
    const req = props.revealRequest;
    if (!req) return;
    const target = req.runId;
    // 目标行就在当前扁平页签（运行中/最近）里时原地滚动，不要把人拽回空间页签；
    // 只有行不在当前页签（折叠空间、默认露出条数外）才切回空间页签展开定位。
    const flatIdx = flatSessions.findIndex((r) => r.runId === target);
    const inCurrentTab = spaceTab !== "spaces" && flatIdx >= 0 && flatIdx < SPACE_FLAT_LIMIT;
    if (!inCurrentTab) {
      const space = spaceTree.find((s) => s.runs.some((r) => r.runId === target));
      setSpaceTab("spaces");
      if (space) {
        const key = workspaceKey(space.path);
        setCollapsedSpaces((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    }
    let elapsed = 0;
    const timer = window.setInterval(() => {
      elapsed += 80;
      const el = rowRefs.current.get(target);
      if (el || elapsed >= 1200) {
        window.clearInterval(timer);
        if (el) revealRow(target);
        props.onRevealDone?.();
      }
    }, 80);
    return () => window.clearInterval(timer);
  }, [props.revealRequest, props.onRevealDone, revealRow, spaceTree, spaceTab, flatSessions]);

  useEffect(() => {
    void invoke("app:info", {}).then(
      (info) => setOsUser(info.osUser ?? ""),
      () => setOsUser(""),
    );
  }, []);

  const displayName = useMemo(() => formatProfileDisplayName(osUser), [osUser]);
  const initials = useMemo(() => profileInitials(displayName), [displayName]);
  const planLabel = useMemo(() => profilePlanLabel(props.settings), [props.settings]);
  const daemonConnected = props.connection?.status === "connected";
  const profileTitle = daemonTooltip(t, props.connection);
  const nowMs = Date.now();
  const assistantNavActive = props.route === "main" && isSessionDraft(props.sessionView);
  const taskTitlesByPath = props.workspace?.taskTitlesByPath ?? {};

  /** 会话行：空间树与扁平页签共用一套渲染。 */
  const renderSessionRow = (run: RunListEntry) => {
    const draft = run.isDraft === true;
    const pinned = !draft && isTaskPinned(run);
    const forkSource = run.forkFromRunId ? forkSources.get(run.runId) ?? null : null;
    const running = !draft && isLiveSession(run.status);
    return (
      <li
        key={run.runId}
        ref={(el) => {
          if (el) rowRefs.current.set(run.runId, el);
          else rowRefs.current.delete(run.runId);
        }}
      >
        <div
          className={`nd-item nd-session-row ${run.runId === props.activeRunId ? "active" : ""} ${draft ? "draft" : ""} ${running ? "running" : ""} ${pinned ? "pinned" : ""}`}
          role="button"
          tabIndex={0}
          title={run.prompt}
          onContextMenu={(e) => void openContextMenu(e, { kind: "task", run })}
          onClick={(e) => {
            const el = e.target as HTMLElement;
            if (el.closest(".nd-item-actions, button, a")) return;
            props.onOpenRun(run);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              if ((e.target as HTMLElement).closest(".nd-item-actions, button")) return;
              e.preventDefault();
              props.onOpenRun(run);
            }
          }}
        >
          <span
            className={`nd-dot ${draft ? "draft" : run.status}`}
            aria-hidden
            title={draft ? t("sidebar.tasks.draft") : run.status}
          />
          <span className="nd-item-title">
            {pinned ? (
              <span className="nd-pin-icon" title={t("sidebar.tasks.pinned")} aria-hidden>
                <Icon name="pin" size={12} />
              </span>
            ) : null}
            {run.forkFromRunId ? (
              <button
                type="button"
                className="nd-fork-icon"
                title={
                  forkSource
                    ? t("sidebar.tasks.forkedFrom", {
                        title: sidebarTaskTitle(forkSource, taskTitlesByPath),
                      })
                    : t("sidebar.tasks.forked")
                }
                aria-label={t("sidebar.tasks.forked")}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (forkSource) openForkSource(forkSource);
                }}
              >
                <Icon name="branch" size={12} />
              </button>
            ) : null}
            <span className="nd-item-title-text">{sidebarTaskTitle(run, taskTitlesByPath)}</span>
          </span>
          <span className="nd-item-meta">
            {draft
              ? t("sidebar.tasks.draftHint")
              : formatRelative(t, run.latestActivityAtMs ?? run.createdAtMs, nowMs)}
          </span>
          <span className="nd-item-actions">
            <button
              type="button"
              className="icon-btn nd-item-more"
              title={t("sidebar.tasks.moreActions")}
              aria-label={t("sidebar.tasks.moreActions")}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e) => openTaskMenu(e, run)}
            >
              <Icon name="ellipsis" size={18} />
            </button>
          </span>
        </div>
      </li>
    );
  };

  const taskMenuFor = useCallback(
    (run: RunListEntry): ContextMenuItem[] =>
      buildTaskMenuItems({
        t,
        run,
        taskTitlesByPath,
        isPinned: isTaskPinned(run),
        isArchived: isTaskArchived(run),
        onOpenForkSource: forkSources.get(run.runId)
          ? () => openForkSource(forkSources.get(run.runId)!)
          : undefined,
        onOpenEditorWindow: () => {
          void (async () => {
            await Promise.resolve(props.onOpenRun(run));
            props.onOpenEditor(run.workspaceRoot, {
              forceNew: true,
              sessionRootRunId: run.runId,
            });
          })();
        },
        onRename: (label) => {
          setRenameTask({ run, initialTitle: label });
        },
        onTogglePin: (pinned) => void Promise.resolve(props.onTogglePinTask(run, pinned)),
        onToggleArchive: (archived) => void Promise.resolve(props.onToggleArchiveTask(run, archived)),
        onDismiss: () => props.onDismissRun(run),
        onShare: () => void Promise.resolve(props.onShareTask(run)),
      }),
    [props, t, taskTitlesByPath, isTaskPinned, isTaskArchived, forkSources, openForkSource],
  );

  const openTaskMenu = useCallback(
    (e: MouseEvent<HTMLElement>, run: RunListEntry) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      setContextMenu({
        x: rect.right + 6,
        y: rect.top - 4,
        items: taskMenuFor(run),
      });
    },
    [taskMenuFor],
  );

  const reorderSpaces = (from: string, to: string) => {
    if (from === to) return;
    const paths = spaceTree.map((s) => s.path);
    const fromIdx = paths.indexOf(from);
    const toIdx = paths.indexOf(to);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...paths];
    const [item] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, item!);
    props.onReorderWorkspaces(next);
  };

  const onSpaceDragStart = (e: DragEvent, space: { path: string; kind: string }) => {
    if (space.kind === "workbench") {
      e.preventDefault();
      return;
    }
    setDragPath(space.path);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", space.path);
  };

  const onSpaceDragOver = (e: DragEvent, space: { path: string; kind: string }) => {
    if (space.kind === "workbench" || !dragPath || dragPath === space.path) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropPath(space.path);
  };

  const onSpaceDrop = (e: DragEvent, space: { path: string; kind: string }) => {
    e.preventDefault();
    if (space.kind === "workbench" || !dragPath) return;
    reorderSpaces(dragPath, space.path);
    setDragPath(null);
    setDropPath(null);
  };

  const endDrag = () => {
    setDragPath(null);
    setDropPath(null);
  };

  const toggleSpaceTasks = useCallback((path: string, expand: boolean) => {
    const key = workspaceKey(path);
    if (expand) {
      setCollapsedSpaces((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      return;
    }
    setCollapsingSpaces((prev) => new Set(prev).add(key));
    setCollapsedSpaces((prev) => new Set(prev).add(key));
    window.setTimeout(() => {
      setCollapsingSpaces((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }, SPACE_TASKS_ANIM_MS);
  }, []);

  const openContextMenu = useCallback(
    (e: MouseEvent, target: ContextTarget) => {
      e.preventDefault();
      e.stopPropagation();
      const items: ContextMenuItem[] = [];
      if (target.kind === "space") {
        items.push(
          ...buildSpaceMenuItems({
            t,
            removable: target.kind2 !== "workbench",
            onOpenEditor: () => props.onOpenEditor(target.path, { forceNew: true }),
            onRevealInFolder: () => props.onRevealInFolder?.(target.path),
            onRemove: () => props.onRemoveWorkspace(target.path),
          }),
        );
      } else {
        items.push(...taskMenuFor(target.run));
      }
      if (items.length === 0) return;
      setContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [props, t, taskMenuFor],
  );

  /** 文案按实际态给，title 与 aria-label 同源：三种态共用「已就绪」会让读屏在下载中误报。 */
  const updateChipLabel =
    !update || !updateVersion
      ? ""
      : update.state === "downloaded"
        ? t("update.badge.title", { version: updateVersion })
        : update.state === "downloading"
          ? t("update.badge.downloading", { version: updateVersion, percent: update.percent })
          : t("update.badge.available", { version: updateVersion });

  return (
    <aside
      className={`nd-sidebar${collapsed ? " is-collapsed" : ""}`}
      data-collapsible={canCollapse ? "1" : undefined}
    >
      <div className="nd-sidebar-head">
        {/* 产品 logo 就是 Launchpad 入口：点它展开磁贴面板（与原先右下角那颗按钮同一面板）。
            可折叠皮肤收起态的展开键在图标轨最底部，logo 位在两态下都是 Launchpad。 */}
        {props.onOpenLaunchpad ? (
          <button
            type="button"
            className="nd-brand-logo"
            title={t("launchpad.aria")}
            aria-label={t("launchpad.aria")}
            onClick={props.onOpenLaunchpad}
          >
            <AppLogo size={24} />
          </button>
        ) : null}
        <span className="nd-sidebar-brand">{t("app.name")}</span>
        {appVersion ? <span className="nd-sidebar-version">V{appVersion}</span> : null}
        {/* 有新版本时挂在版本号后面：整窗唯一「版本 → 新版本」的语义落点，侧栏条被关掉也还在。 */}
        {update && updateVersion ? (
          <button
            type="button"
            className={`nd-update-chip${
              update.state === "downloaded" ? " ready" : update.state === "downloading" ? " downloading" : ""
            }`}
            title={updateChipLabel}
            aria-label={updateChipLabel}
            onClick={() => {
              // 胶囊永远是入口：收起时先展开；已就绪且那条还开着才直接装。
              if (props.updateBarDismissed) props.onShowUpdateBar?.();
              else if (update.state === "downloaded") props.onInstallUpdate?.();
            }}
          >
            {/* 胶囊自身就是进度条：按 percent 填色 + 斜纹流动，版本号原样保留、不撑宽。
                侧栏底部那条被收掉后，这里是唯一的进度出口。 */}
            {update.state === "downloading" ? (
              <span
                className="nd-update-chip-fill"
                aria-hidden="true"
                style={{ width: `${update.percent}%` }}
              />
            ) : null}
            <span className="nd-update-chip-arrow" aria-hidden>
              ↑
            </span>
            <span>{updateVersion}</span>
          </button>
        ) : null}
        <span className="spacer" />
        {/* 展开态：头部右端一颗收起键，把它压回图标轨 */}
        {canCollapse && !collapsed ? (
          <button
            type="button"
            className="icon-btn nd-sidebar-collapse"
            title={t("sidebar.collapse")}
            aria-label={t("sidebar.collapse")}
            aria-expanded
            onClick={() => applyCollapsed(true)}
          >
            <Icon name="chevron" size={20} />
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn"
          title={t("sidebar.search")}
          aria-label={t("sidebar.search")}
          onClick={props.onSearch}
        >
          <Icon name="search" size={22} />
        </button>
      </div>
      <nav className="nd-primary-nav" aria-label={t("sidebar.nav.aria")}>
        <button
          type="button"
          className={`nd-nav-item ${assistantNavActive ? "active" : ""}`}
          title={collapsed ? t("sidebar.nav.assistant") : undefined}
          onClick={() => {
            props.onNavigate("main");
            props.onStartNewTask();
          }}
        >
          <Icon name="newTask" size={20} />
          <span>{t("sidebar.nav.assistant")}</span>
        </button>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "automation" ? "active" : ""}`}
          title={collapsed ? t("sidebar.nav.automation") : undefined}
          onClick={() => props.onNavigate("automation")}
        >
          <Icon name="autoTask" size={20} />
          <span>{t("sidebar.nav.automation")}</span>
        </button>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "experts" ? "active" : ""}`}
          title={collapsed ? t("sidebar.nav.experts") : undefined}
          onClick={() => props.onNavigate("experts")}
        >
          <Icon name="bot" size={20} />
          <span>{t("sidebar.nav.experts")}</span>
        </button>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "skills" || props.route === "connectors" ? "active" : ""}`}
          title={collapsed ? t("sidebar.nav.skillsTools") : undefined}
          onClick={() => props.onNavigate("skills")}
        >
          <Icon name="plug" size={20} />
          <span>{t("sidebar.nav.skillsTools")}</span>
        </button>
        <button
          type="button"
          className={`nd-nav-item ${props.route === "workshop" ? "active" : ""}`}
          title={collapsed ? t("sidebar.nav.workshop") : undefined}
          onClick={() => props.onNavigate("workshop")}
        >
          <Icon name="workshop" size={20} />
          <span>{t("sidebar.nav.workshop")}</span>
        </button>
      </nav>

      <div className="nd-sidebar-scroll">
        <div className="nd-section-head nd-space-tabs" role="tablist" aria-label={t("sidebar.spaces")}>
          {SPACE_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={spaceTab === tab.key}
              className={`nd-space-tab${spaceTab === tab.key ? " active" : ""}`}
              onClick={() => setSpaceTab(tab.key)}
            >
              {t(tab.label)}
              {tab.key === "running" && liveSessions.length > 0 ? (
                <span className="nd-space-tab-count">{liveSessions.length}</span>
              ) : null}
            </button>
          ))}
          <span className="spacer" />
          <button className="icon-btn" title={t("sidebar.spaces.add")} onClick={props.onPickWorkspace}>
            <Icon name="plus" size={16} />
          </button>
        </div>

        {props.runsError ? (
          <div className="nd-empty-hint">{t("sidebar.tasks.error", { detail: props.runsError })}</div>
        ) : props.runs === null ? (
          <div className="nd-empty-hint">{t("sidebar.tasks.loading")}</div>
        ) : spaceTab !== "spaces" ? (
          flatSessions.length === 0 ? (
            <div className="nd-space-flat-empty">
              <span className="nd-space-flat-empty-icon" aria-hidden>
                <Icon name={spaceTab === "running" ? "refreshCw" : "history"} size={15} />
              </span>
              <span className="nd-space-flat-empty-text">
                {t(spaceTab === "running" ? "sidebar.spaces.runningEmpty" : "sidebar.spaces.recentEmpty")}
              </span>
            </div>
          ) : (
            <ul className="nd-space-tasks nd-space-flat">
              {flatSessions.slice(0, SPACE_FLAT_LIMIT).map(renderSessionRow)}
            </ul>
          )
        ) : spaceTree.length === 0 ? (
          <div className="nd-empty-hint">{t("sidebar.spaces.empty")}</div>
        ) : (
          <>
          {spaceTree.map((space) => {
            const isCurrent = current !== null && sameWorkspace(space.path, current.path);
            const label = spaceLabel(t, space);
            const draggable = space.kind !== "workbench";
            const hasTasks = space.runs.length > 0;
            const spaceUiKey = workspaceKey(space.path);
            const tasksExpanded = hasTasks && !collapsedSpaces.has(spaceUiKey);
            const tasksCollapsing = collapsingSpaces.has(spaceUiKey);
            const storedLimit = sessionLimitByPath[spaceUiKey] ?? SPACE_SESSIONS_INITIAL;
            const activeIdx = props.activeRunId
              ? space.runs.findIndex((run) => run.runId === props.activeRunId)
              : -1;
            // 当前打开的会话即使落在默认窗口之后，也要露出来。
            const sessionLimit = Math.min(
              space.runs.length,
              Math.max(storedLimit, activeIdx >= 0 ? activeIdx + 1 : 0),
            );
            const runs = space.runs.slice(0, sessionLimit);
            const hiddenSessions = space.runs.length - runs.length;
            const canCollapseSessions = storedLimit > SPACE_SESSIONS_INITIAL;
            return (
              <div
                key={space.path}
                className={`nd-space-block${dragPath === space.path ? " dragging" : ""}${dropPath === space.path ? " drop-target" : ""}${tasksExpanded ? " expanded" : ""}${tasksCollapsing ? " collapsing" : ""}`}
                onDragOver={(e) => onSpaceDragOver(e, space)}
                onDrop={(e) => onSpaceDrop(e, space)}
                onDragLeave={() => dropPath === space.path && setDropPath(null)}
              >
                <div
                  className={`nd-space-row ${isCurrent ? "active" : ""}${hasTasks ? " has-children" : ""}${tasksExpanded ? " expanded" : ""}`}
                  onContextMenu={(e) =>
                    void openContextMenu(e, {
                      kind: "space",
                      path: space.path,
                      name: label,
                      inRecents: space.inRecents,
                      kind2: space.kind,
                    })
                  }
                >
                  <SpaceFolderIcon open={tasksExpanded} size={14} />
                  <button
                    type="button"
                    className="nd-space-name nd-plain"
                    title={space.path}
                    onClick={() => props.onOpenWorkspace(space.path)}
                  >
                    {label}
                    {hasTasks ? <span className="nd-space-count">({space.runs.length})</span> : null}
                  </button>
                  <div className="nd-space-actions">
                    {hasTasks ? (
                      <button
                        type="button"
                        className="icon-btn nd-space-chev"
                        title={t("sidebar.spaces.toggleTasks")}
                        aria-label={t("sidebar.spaces.toggleTasks")}
                        aria-expanded={tasksExpanded}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSpaceTasks(space.path, !tasksExpanded);
                        }}
                      >
                        <Icon name="chevron" size={16} className="nd-space-chev-icon" />
                      </button>
                    ) : null}
                    {draggable ? (
                      <span
                        className="nd-drag-handle"
                        title={t("sidebar.spaces.reorder")}
                        draggable
                        onDragStart={(e) => onSpaceDragStart(e, space)}
                        onDragEnd={endDrag}
                      >
                        ⋮⋮
                      </span>
                    ) : null}
                    <button
                      className="icon-btn nd-space-new"
                      title={t("sidebar.spaces.addMenu", { name: label })}
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        setAddMenu({ x: rect.left, y: rect.bottom + 4, path: space.path, name: label });
                      }}
                    >
                      <Icon name="plus" size={18} />
                    </button>
                    {(space.inRecents || space.runs.length > 0) && space.kind !== "workbench" ? (
                      <button
                        className="icon-btn nd-remove"
                        title={t("sidebar.spaces.remove")}
                        onClick={() => props.onRemoveWorkspace(space.path)}
                      >
                        <Icon name="x" size={13} />
                      </button>
                    ) : null}
                  </div>
                </div>
                {hasTasks ? (
                  <div className="nd-space-tasks-anim">
                    <div className="nd-space-tasks-inner">
                  <ul className="nd-space-tasks">
                    {runs.map(renderSessionRow)}
                  </ul>
                  {hiddenSessions > 0 || canCollapseSessions ? (
                    <div className="nd-space-more-row">
                      {hiddenSessions > 0 ? (
                        <button
                          type="button"
                          className="nd-space-more"
                          onClick={() =>
                            setSessionLimitByPath((prev) => ({
                              ...prev,
                              [spaceUiKey]: sessionLimit + SPACE_SESSIONS_BATCH,
                            }))
                          }
                        >
                          {t("sidebar.spaces.sessionsMore", { n: hiddenSessions })}
                          <Icon name="chevron" size={12} className="nd-space-more-chev" />
                        </button>
                      ) : (
                        <span />
                      )}
                      {canCollapseSessions ? (
                        <button
                          type="button"
                          className="nd-space-less"
                          onClick={(event) =>
                            collapseKeepingAnchor(event.currentTarget.parentElement, () =>
                              setSessionLimitByPath((prev) => ({
                                ...prev,
                                [spaceUiKey]: SPACE_SESSIONS_INITIAL,
                              })),
                            )
                          }
                        >
                          {t("sidebar.spaces.collapse")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  </div>
                </div>
                ) : (
                  <p className="nd-space-empty">{t("sidebar.spaces.noTasks")}</p>
                )}
              </div>
            );
          })}
          </>
        )}
        {/* 「运行中」只答「谁在跑」：归档分组挂在页签下方会读成归档项也在运行中。 */}
        {archivedSessions.length > 0 && spaceTab !== "running" ? (
          <div className={`nd-archived${archivedExpanded ? " expanded" : ""}`}>
            <button
              type="button"
              className="nd-archived-head"
              aria-expanded={archivedExpanded}
              title={t("sidebar.tasks.archived")}
              onClick={() => setArchivedOpen(!archivedOpen)}
            >
              <Icon name="archive" size={14} />
              <span className="nd-archived-label">{t("sidebar.tasks.archived")}</span>
              <span className="nd-space-count">({archivedSessions.length})</span>
              <Icon name="chevron" size={14} className="nd-space-chev-icon nd-archived-chev" />
            </button>
            {archivedExpanded ? (
              <ul className="nd-space-tasks nd-archived-tasks">{archivedSessions.map(renderSessionRow)}</ul>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="nd-sidebar-bottom">
        {showUpdateBar && update ? (
          <div
            className={`nd-update-bar${update.state === "downloaded" ? " ready" : ""}`}
            data-state={update.state}
            role="status"
          >
            <div className="nd-update-bar-head">
              <span className="nd-update-bar-title">
                {update.state === "error"
                  ? update.code === "signature"
                    ? t("update.bar.verifyFailed")
                    : t("update.bar.failed")
                  : update.state === "downloaded"
                    ? t("update.bar.ready")
                    : update.state === "paused"
                      ? t("update.bar.paused")
                      : t("update.bar.title", { version: updateVersion ?? "" })}
              </span>
              {update.state === "available" && update.totalBytes ? (
                <span className="nd-update-bar-size">{formatSize(update.totalBytes)}</span>
              ) : null}
              {update.state === "downloaded" && updateVersion ? (
                <span className="nd-update-bar-size">{updateVersion}</span>
              ) : null}
              {update.state === "paused" && updateVersion ? (
                <span className="nd-update-bar-size">{updateVersion}</span>
              ) : null}
              {update.state === "downloading" ? (
                <button type="button" className="nd-update-bar-mini" onClick={() => props.onPauseUpdate?.()}>
                  {t("update.bar.pause")}
                </button>
              ) : null}
              {update.state === "paused" ? (
                <button type="button" className="nd-update-bar-mini" onClick={() => props.onCancelUpdate?.()}>
                  {t("update.bar.cancelDownload")}
                </button>
              ) : null}
              {update.state === "error" && update.code !== "signature" ? (
                <button type="button" className="nd-update-bar-mini" onClick={() => props.onDownloadUpdate?.()}>
                  {t("update.bar.retry")}
                </button>
              ) : null}
              <button
                type="button"
                className="icon-btn nd-update-bar-x"
                title={t("update.bar.dismiss")}
                aria-label={t("update.bar.dismiss")}
                onClick={() => props.onDismissUpdateBar?.()}
              >
                ×
              </button>
            </div>
            {update.state === "downloading" ? (
              <>
                <div className="nd-update-bar-row">
                  <span className="nd-update-bar-track">
                    <i style={{ width: `${update.percent}%` }} />
                  </span>
                  <em className="nd-update-bar-pct">{update.percent}%</em>
                </div>
                <div className="nd-update-bar-meta">
                  {(() => {
                    const speed = formatSpeed(update.bytesPerSecond);
                    const eta = formatEta(update.total - update.transferred, update.bytesPerSecond);
                    if (!speed) return t("update.bar.etaPending");
                    return eta === null ? speed : t("update.bar.speedEta", { speed, eta });
                  })()}
                </div>
              </>
            ) : null}
            {update.state === "paused" ? (
              <>
                <div className="nd-update-bar-row">
                  <span className="nd-update-bar-track nd-update-bar-track-paused">
                    <i style={{ width: `${update.percent}%` }} />
                  </span>
                  <em className="nd-update-bar-pct">{update.percent}%</em>
                </div>
                <div className="nd-update-bar-meta">
                  {t("update.bar.pausedProgress", {
                    size: formatSize(update.transferred) || formatSize(update.total),
                    percent: update.percent,
                  })}
                </div>
              </>
            ) : null}
            {update.state === "available" ? (
              <button type="button" className="nd-update-bar-cta" onClick={() => props.onDownloadUpdate?.()}>
                {t("update.bar.download")}
              </button>
            ) : null}
            {update.state === "paused" ? (
              <button type="button" className="nd-update-bar-cta" onClick={() => props.onResumeUpdate?.()}>
                {t("update.bar.resume")}
              </button>
            ) : null}
            {update.state === "downloaded" ? (
              <button type="button" className="nd-update-bar-cta" onClick={() => props.onInstallUpdate?.()}>
                {t("update.bar.install")}
              </button>
            ) : null}
            {update.state === "error" ? (
              <div className="nd-update-bar-meta" title={update.detail}>
                {update.code === "signature"
                  ? t("update.bar.signatureMismatch")
                  : update.transferred
                    ? t("update.bar.failedTransferred", { size: formatSize(update.transferred) })
                    : update.detail}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="nd-sidebar-profile">
          <button type="button" className="nd-sidebar-profile-main" title={profileTitle} onClick={props.onDaemonClick}>
            <span className={`nd-sidebar-avatar${daemonConnected ? " connected" : ""}`} aria-hidden>
              {initials}
            </span>
            <span className="nd-sidebar-profile-text">
              <span className="nd-sidebar-profile-name">{displayName}</span>
              <span className="nd-sidebar-profile-plan">{planLabel}</span>
            </span>
          </button>
          <div className="nd-sidebar-profile-actions">
            <button type="button" className="icon-btn" title={t("sidebar.settings")} onClick={() => props.onNavigate("settings")}>
              <Icon name="settings" size={19} />
            </button>
          </div>
        </div>
      </div>

      {contextMenu ? (
        <ContextMenu x={contextMenu.x} y={contextMenu.y} items={contextMenu.items} onClose={() => setContextMenu(null)} />
      ) : null}
      {renameTask ? (
        <TaskRenameDialog
          initialTitle={renameTask.initialTitle}
          busy={renameBusy}
          onClose={() => {
            if (renameBusy) return;
            setRenameTask(null);
          }}
          onSubmit={(title) => {
            setRenameBusy(true);
            void Promise.resolve(props.onRenameTask(renameTask.run, title))
              .then(() => setRenameTask(null))
              .finally(() => setRenameBusy(false));
          }}
        />
      ) : null}
      {addMenu ? (
        <WorkspaceAddPopover
          x={addMenu.x}
          y={addMenu.y}
          workspacePath={addMenu.path}
          boundSkills={props.workspace?.toolDefaultsByPath[addMenu.path]?.skills ?? []}
          boundConnectors={props.workspace?.toolDefaultsByPath[addMenu.path]?.connectors ?? []}
          boundExperts={props.workspace?.toolDefaultsByPath[addMenu.path]?.experts ?? []}
          onNewTask={() => props.onWorkspaceNewTask(addMenu.path)}
          onToolDefaultsChange={(patch) => props.onWorkspaceToolDefaultsChange(addMenu.path, patch)}
          onManageSkills={props.onManageSkills}
          onUploadSkill={props.onUploadSkill}
          onManageConnectors={props.onManageConnectors}
          onUploadExpert={props.onUploadExpert}
          onManageExperts={props.onManageExperts}
          onOpenSkillDetail={props.onOpenSkillDetail}
          onOpenConnectorDetail={props.onOpenConnectorDetail}
          onOpenExpertDetail={props.onOpenExpertDetail}
          onClose={() => setAddMenu(null)}
        />
      ) : null}
      {/* 可折叠皮肤收起态：图标轨最底部一颗展开键，把列表列拉回来 */}
      {collapsed ? (
        <button
          type="button"
          className="nd-sidebar-expand"
          title={t("sidebar.expand")}
          aria-label={t("sidebar.expand")}
          aria-expanded={false}
          onClick={() => applyCollapsed(false)}
        >
          <Icon name="chevron" size={18} />
        </button>
      ) : null}
    </aside>
  );
}

function formatRelative(
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
  ms: number,
  nowMs: number,
): string {
  const rel = relativeTime(ms, nowMs);
  switch (rel.unit) {
    case "now":
      return t("time.now");
    case "minutes":
      return t("time.minutes", { n: rel.value });
    case "hours":
      return t("time.hours", { n: rel.value });
    case "days":
      return t("time.days", { n: rel.value });
    case "date": {
      if (rel.ms === 0) return "";
      const d = new Date(rel.ms);
      const md = `${d.getMonth() + 1}/${d.getDate()}`;
      // 侧栏只给得了一窄列：今年省年份，跨年也只留两位。
      return d.getFullYear() === new Date(nowMs).getFullYear()
        ? md
        : `${String(d.getFullYear()).slice(2)}/${md}`;
    }
  }
}

function daemonTooltip(t: (k: MessageKey, p?: Record<string, string | number>) => string, c: ConnectionState | null): string {
  switch (c?.status) {
    case "connected":
      return t("daemon.connected", { version: c.version ?? "" });
    case "starting":
      return t("daemon.starting");
    case "connecting":
      return t("daemon.connecting");
    default:
      return t("daemon.disconnected");
  }
}
