/**
 * terminal 皮肤的会话侧栏（壳层槽位实现，V1 磷光 CRT）。
 *
 * 对齐原型 `scratch/laji-tty-chrome-prototype.html` / `laji-tty-chrome-styles.html` V1：
 *   动作入口 = :new 命令行；会话 = 文件行（▸ 名称 ····· 相对时间）；
 *   分组 = 按工作区一个组（├─ 名称 (n)），当前工作区在最上，其余按最近活跃排序；
 *   每组默认只露最近几条，`└─ +N older …` 展开 / fold 收起；
 *   底部 = user@model + ⚙(:set)。
 * 与内置 Sidebar 吃同一份 props（见 `sidebarFor`），缺什么功能也只是不渲染，
 * 不影响 App 壳层的其余部分。支持折叠成图标列。
 */

import { Fragment, useCallback, useMemo, useState, type ComponentProps, type MouseEvent } from "react";
import type { RunListEntry } from "@laji/client-core/shared/run-list";
import { isRunArchived, sameWorkspace } from "../../../shared/run-list";
import { useT } from "../../i18n";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu";
import { buildSpaceMenuItems, buildTaskMenuItems } from "../task-menu";
import { TaskRenameDialog } from "../TaskRenameDialog";
import { WorkspaceAddPopover } from "../WorkspaceAddPopover";
import { Sidebar } from "../Sidebar";

type SidebarProps = ComponentProps<typeof Sidebar>;

/** 当前工作区默认露出的会话行数。 */
const PREVIEW = 8;
/** 其他工作区默认露出的会话行数（更克制，避免多工作区时列表洪泛）。 */
const PREVIEW_OTHER = 4;
/** 「已归档」分组在 expanded 里的 key（不是真实工作区路径）。 */
const ARCHIVED_KEY = "\u0000archived";

function age(ms: number): string {
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  const d = Math.floor(s / 86400);
  return d < 30 ? `${d}d` : `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()}`;
}

function spaceName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

interface RunGroup {
  path: string;
  list: RunListEntry[];
}

export function TtySidebar(props: SidebarProps) {
  const t = useT();
  const [mini, setMini] = useState(false);
  /** 每个工作区的展开状态（key=workspaceRoot）。缺省 = 折叠预览。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [renameTask, setRenameTask] = useState<{ run: RunListEntry; initialTitle: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  /** 工作区 + 弹窗（WorkspaceAddPopover）：新建任务 / 绑定技能·MCP·专家。 */
  const [addMenu, setAddMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const currentPath = props.workspace?.current?.path ?? null;
  const taskTitlesByPath = props.workspace?.taskTitlesByPath ?? {};
  const pinnedTaskIdsByPath = props.workspace?.pinnedTaskIdsByPath ?? {};
  const archivedTaskIdsByPath = props.workspace?.archivedTaskIdsByPath ?? {};

  const isTaskArchived = useCallback(
    (run: RunListEntry): boolean => isRunArchived(run, archivedTaskIdsByPath),
    [archivedTaskIdsByPath],
  );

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

  /** 会话行右键菜单：与 default 皮肤 Sidebar 同一套动作，皮肤按 tty 渲染。 */
  const openTaskMenu = useCallback(
    (e: MouseEvent<HTMLElement>, run: RunListEntry) => {
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        items: buildTaskMenuItems({
          t,
          run,
          taskTitlesByPath,
          isPinned: isTaskPinned(run),
          isArchived: isTaskArchived(run),
          onOpenEditorWindow: () => {
            void (async () => {
              await Promise.resolve(props.onOpenRun(run));
              props.onOpenEditor(run.workspaceRoot, {
                forceNew: true,
                sessionRootRunId: run.runId,
              });
            })();
          },
          onRename: (label) => setRenameTask({ run, initialTitle: label }),
          onTogglePin: (pinned) => void Promise.resolve(props.onTogglePinTask(run, pinned)),
          onToggleArchive: (archived) => void Promise.resolve(props.onToggleArchiveTask(run, archived)),
          onDismiss: () => props.onDismissRun(run),
          onShare: () => void Promise.resolve(props.onShareTask(run)),
        }),
      });
    },
    [t, taskTitlesByPath, isTaskPinned, isTaskArchived, props],
  );

  /** 工作区分组行右键菜单（┌─/├─ 标题行）。 */
  const openSpaceMenu = useCallback(
    (e: MouseEvent<HTMLElement>, path: string) => {
      e.preventDefault();
      e.stopPropagation();
      const rec =
        props.workspace?.recent.find((w) => w.path === path) ??
        (props.workspace?.current?.path === path ? props.workspace.current : null);
      const removable = rec !== null && rec !== undefined && rec.kind !== "workbench";
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        items: buildSpaceMenuItems({
          t,
          removable,
          onOpenEditor: () => props.onOpenEditor(path, { forceNew: true }),
          onRevealInFolder: () => props.onRevealInFolder?.(path),
          onRemove: () => props.onRemoveWorkspace(path),
        }),
      });
    },
    [t, props],
  );

  const { here, groups } = useMemo(() => {
    const here: RunListEntry[] = [];
    const byRoot = new Map<string, RunListEntry[]>();
    for (const r of props.runs ?? []) {
      // 归档会话离开普通分组，统一收到尾巴上的「archived」分组。
      if (!r.isDraft && isTaskArchived(r)) continue;
      if (currentPath !== null && r.workspaceRoot === currentPath) {
        here.push(r);
        continue;
      }
      const key = r.workspaceRoot || "(no workspace)";
      const bucket = byRoot.get(key);
      if (bucket) bucket.push(r);
      else byRoot.set(key, [r]);
    }
    // 置顶会话浮到组顶（与 default 皮肤 buildWorkspaceTaskTree 同规则），其余最新在前
    const pinRank = (r: RunListEntry): number => {
      for (const [root, ids] of Object.entries(pinnedTaskIdsByPath)) {
        if (!sameWorkspace(root, r.workspaceRoot)) continue;
        return ids.includes(r.runId) ? 0 : 1;
      }
      return 1;
    };
    const byTime = (a: RunListEntry, b: RunListEntry) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0);
    const pinFirst = (a: RunListEntry, b: RunListEntry) => pinRank(a) - pinRank(b) || byTime(a, b);
    here.sort(pinFirst);
    for (const list of byRoot.values()) list.sort(pinFirst);
    // 其他工作区按各自最近一条会话的活跃时间排序
    const groups: RunGroup[] = [...byRoot.entries()]
      .map(([path, list]) => ({ path, list }))
      .sort((a, b) => (b.list[0]?.createdAtMs ?? 0) - (a.list[0]?.createdAtMs ?? 0));
    return { here, groups };
  }, [props.runs, currentPath, pinnedTaskIdsByPath, isTaskArchived]);

  /** 已归档会话：普通列表不显示，只在这里保留一行回滚入口。 */
  const archived = useMemo(
    () =>
      (props.runs ?? [])
        .filter((r) => !r.isDraft && isTaskArchived(r))
        .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0)),
    [props.runs, isTaskArchived],
  );

  const row = (run: RunListEntry) => (
    <div
      key={run.runId}
      className={`tty-side__row${props.activeRunId === run.runId ? " is-on" : ""}`}
      onClick={() => void props.onOpenRun(run)}
      onContextMenu={(e) => openTaskMenu(e, run)}
      title={run.title}
    >
      <span className="tty-side__ic">{run.status === "executing" ? "◆" : "▸"}</span>
      {isTaskPinned(run) ? (
        <span className="tty-side__pin" title="已置顶">
          ▲
        </span>
      ) : null}
      <span className="tty-side__nm">{run.title || String(run.prompt ?? "").slice(0, 60)}</span>
      <span className="tty-side__age">{age(run.createdAtMs ?? 0)}</span>
    </div>
  );

  const conn = props.connection?.status ?? "disconnected";

  // 折叠预览：默认每组只露最近 n 条；当前激活的会话若被折叠，顶替最后一条保位。
  const preview = (list: RunListEntry[], expandedNow: boolean, n: number): RunListEntry[] => {
    if (expandedNow || list.length <= n) return list;
    const cut = list.slice(0, n);
    if (props.activeRunId) {
      const idx = list.findIndex((r) => r.runId === props.activeRunId);
      const selected = list[idx];
      if (idx >= n && selected && n > 0) cut[n - 1] = selected;
    }
    return cut;
  };
  const moreRow = (total: number, shown: number, expandedNow: boolean, path: string) =>
    total > shown ? (
      <div
        className="tty-side__more"
        onClick={() => setExpanded((s) => ({ ...s, [path]: !s[path] }))}
        title={expandedNow ? "收起" : "展开全部"}
      >
        {expandedNow ? `└─ fold (${total}) ────────` : `└─ +${total - shown} older …`}
      </div>
    ) : null;

  const isEmpty = here.length === 0 && groups.length === 0;

  /** 工作区分组头：右侧 + 弹出添加菜单（新建任务 / 绑定技能·MCP·专家），右键仍是空间菜单。 */
  const grpRow = (path: string, count: number) => (
    <div
      className="tty-side__grp"
      onContextMenu={(e) => openSpaceMenu(e, path)}
      onClick={() => props.onOpenWorkspace(path)}
    >
      <span className="tty-side__grp-t">├─ {spaceName(path)} ({count})</span>
      <span
        className="tty-side__add"
        title={`+ — ${spaceName(path)}`}
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAddMenu({ x: r.right + 6, y: r.top - 4, path });
        }}
      >
        +
      </span>
    </div>
  );

  return (
    <div className={`tty-side2${mini ? " is-mini" : ""}`}>
      <div className="tty-side__grp">
        <span>┌─ WORKBENCH ────────</span>
        <span className="tty-side__fold" onClick={() => setMini(!mini)} title={mini ? "展开" : "折叠"}>
          {mini ? "»" : "«"}
        </span>
      </div>
      <div className="tty-side__cmd" onClick={() => props.onStartNewTask()}>
        <span className="tty-side__pr">❯</span>
        <span className="tty-side__txt">:new — 新建任务</span>
      </div>
      {/* 列表区可滚动：行是 flex 子项，若不隔离会被壳层定高的父容器 flex-shrink 压扁成实心条 */}
      <div className="tty-side__list">
        <div className="tty-side__row" onClick={() => props.onNavigate("automation")}>
          <span className="tty-side__ic">»</span>
          <span className="tty-side__nm">:auto — 自动任务</span>
        </div>
        <div className="tty-side__row" onClick={() => props.onNavigate("workshop")}>
          <span className="tty-side__ic">»</span>
          <span className="tty-side__nm">:lab — 创意工坊</span>
        </div>
        {here.length > 0 || currentPath !== null ? grpRow(currentPath ?? "workspace", here.length) : null}
        {preview(here, expanded[currentPath ?? ""] ?? false, PREVIEW).map(row)}
        {currentPath !== null ? moreRow(here.length, PREVIEW, expanded[currentPath] ?? false, currentPath) : null}
        {isEmpty ? (
          <div className="tty-side__row" style={{ opacity: 0.5 }}>
            <span className="tty-side__ic">·</span>
            <span className="tty-side__nm">no sessions yet</span>
          </div>
        ) : null}
        {groups.map((g) => {
          const open = expanded[g.path] ?? false;
          return (
            <Fragment key={g.path}>
              {grpRow(g.path, g.list.length)}
              {preview(g.list, open, PREVIEW_OTHER).map(row)}
              {moreRow(g.list.length, PREVIEW_OTHER, open, g.path)}
            </Fragment>
          );
        })}
        {archived.length > 0 ? (
          <Fragment>
            <div
              className="tty-side__grp"
              onClick={() => setExpanded((s) => ({ ...s, [ARCHIVED_KEY]: !s[ARCHIVED_KEY] }))}
            >
              <span className="tty-side__grp-t">
                ├─ archived ({archived.length})
              </span>
              <span className="tty-side__fold">{expanded[ARCHIVED_KEY] ? "v" : "›"}</span>
            </div>
            {expanded[ARCHIVED_KEY] ? archived.map(row) : null}
          </Fragment>
        ) : null}
      </div>
      {/* 钉死的工作区入口：不用滚动即可打开新工作区目录 */}
      <div className="tty-side__cmd tty-side__open" onClick={() => props.onPickWorkspace()}>
        <span className="tty-side__pr">❯</span>
        <span className="tty-side__txt">:open — 打开工作区</span>
      </div>
      <div className="tty-side__ft">
        <span className="tty-side__user">edy</span>
        <span className="tty-side__mdl">@ tty · {conn}</span>
        <span className="tty-side__set" onClick={() => props.onNavigate("settings")} title=":set">
          ⚙
        </span>
      </div>
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          variant="tty"
          onClose={() => setContextMenu(null)}
        />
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
    </div>
  );
}
