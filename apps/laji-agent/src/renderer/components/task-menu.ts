// Shared sidebar context-menu builders.
//
// 内置 Sidebar（default 皮肤）与 TtySidebar（terminal 皮肤）吃同一份 props，
// 右键菜单项也必须一致：这里把「会话行」与「工作区分组」两组菜单项抽出来，
// 两个侧栏各自传入回调即可，文案 / 图标 / danger 标记只有一处定义。

import { sidebarTaskTitle, type RunListEntry } from "../../shared/run-list";
import type { MessageKey } from "../i18n";
import type { ContextMenuItem } from "./ContextMenu";

type T = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 会话行右键菜单：草稿只有删除；正式会话 = 编辑器窗口 / 重命名 / 置顶 / 归档 / 删除 / 分享。 */
export function buildTaskMenuItems(args: {
  t: T;
  run: RunListEntry;
  /** workspace.taskTitlesByPath — 重命名标题的覆盖 map。 */
  taskTitlesByPath: Record<string, Record<string, string>>;
  isPinned: boolean;
  /** 已归档的会话只给「取消归档」，不再提供置顶（归档时已把置顶清掉）。 */
  isArchived?: boolean;
  onOpenEditorWindow(): void;
  /** 仅 fork 出来的会话行提供：跳到它复制自的源会话。 */
  onOpenForkSource?(): void;
  onRename(label: string): void;
  onTogglePin?(pinned: boolean): void;
  onToggleArchive?(archived: boolean): void;
  onDismiss(): void;
  onShare(): void;
}): ContextMenuItem[] {
  const { t, run, taskTitlesByPath, isPinned, isArchived = false } = args;
  if (run.isDraft) {
    return [
      {
        id: "delete",
        label: t("sidebar.tasks.menu.delete"),
        icon: "trash",
        danger: true,
        onClick: args.onDismiss,
      },
    ];
  }
  const label = sidebarTaskTitle(run, taskTitlesByPath);
  return [
    {
      id: "open-editor",
      label: t("sidebar.tasks.menu.openEditorWindow"),
      icon: "externalLaunch",
      onClick: args.onOpenEditorWindow,
    },
    // fork 副本的菜单第一项就是「打开源会话」：它是这类会话最想做的跳转，
    // 放在最上面才不用每次都在图标和菜单之间找。
    ...(args.onOpenForkSource
      ? [
          {
            id: "open-fork-source",
            label: t("sidebar.tasks.menu.openForkSource"),
            icon: "branch" as const,
            onClick: args.onOpenForkSource,
          },
        ]
      : []),
    {
      id: "rename",
      label: t("sidebar.tasks.menu.rename"),
      icon: "pencil",
      onClick: () => args.onRename(label),
    },
    // 图钉而不是书签：置顶是「钉在顶上」，书签留给记忆项（见 Icon 的 bookmark/shirt 注释）。
    ...(isArchived || !args.onTogglePin
      ? []
      : [
          {
            id: "pin",
            label: isPinned ? t("sidebar.tasks.menu.unpin") : t("sidebar.tasks.menu.pin"),
            icon: "pin" as const,
            onClick: () => args.onTogglePin?.(!isPinned),
          },
        ]),
    ...(args.onToggleArchive
      ? [
          {
            id: "archive",
            label: isArchived ? t("sidebar.tasks.menu.unarchive") : t("sidebar.tasks.menu.archive"),
            icon: "archive" as const,
            onClick: () => args.onToggleArchive?.(!isArchived),
          },
        ]
      : []),
    {
      id: "delete",
      label: t("sidebar.tasks.menu.delete"),
      icon: "trash",
      danger: true,
      onClick: args.onDismiss,
    },
  ];
}

/** 工作区分组行右键菜单：编辑器打开 / 文件夹显示 / 从列表移除（仅最近列表里的非 workbench）。 */
export function buildSpaceMenuItems(args: {
  t: T;
  /** 出现在最近工作区列表里且非内置 workbench 时才可移除。 */
  removable: boolean;
  onOpenEditor(): void;
  onRevealInFolder(): void;
  onRemove(): void;
}): ContextMenuItem[] {
  const { t } = args;
  const items: ContextMenuItem[] = [
    {
      id: "open-editor",
      label: t("context.openInEditor"),
      icon: "externalLaunch",
      onClick: args.onOpenEditor,
    },
    {
      id: "reveal-in-folder",
      label: t("context.revealInFolder"),
      icon: "externalLaunch",
      onClick: args.onRevealInFolder,
    },
  ];
  if (args.removable) {
    items.push({
      id: "remove",
      label: t("sidebar.spaces.remove"),
      onClick: args.onRemove,
    });
  }
  return items;
}
