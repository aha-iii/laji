// 插件贡献类别的展示元数据：图标、分组名、卡片上的类别标签、没有说明时的兜底一句话。
//
// 创意工坊的详情弹层和插件中心右栏读的是同一份 `card.items`，分组顺序与图标也必须一致，
// 否则同一个插件在两处看起来像两个东西——所以这份表放在这里共用，不各写一套。
import type { IconName } from "@nerve-ext/webview/components/Icon";

import type { PluginContributionKind } from "../shared/desktop-messages";
import type { MessageKey } from "./i18n";

/** 分组顺序：从「模型能直接用的东西」排到「纯后台」。 */
export const KIND_ORDER: PluginContributionKind[] = [
  "skill",
  "expert",
  "tool",
  "mcp",
  "rule",
  "contextLayer",
  "workbench",
  "skin",
  "intro",
  "app",
];

export const KIND_META: Record<
  PluginContributionKind,
  { icon: IconName; group: MessageKey; badge: MessageKey; note: MessageKey }
> = {
  skill: {
    icon: "skill",
    group: "workshop.detail.group.skill",
    badge: "workshop.detail.item.skill",
    note: "workshop.detail.note.skill",
  },
  expert: {
    icon: "users",
    group: "workshop.detail.group.expert",
    badge: "workshop.detail.item.expert",
    note: "workshop.detail.note.expert",
  },
  mcp: {
    icon: "plug",
    group: "workshop.detail.group.mcp",
    badge: "workshop.detail.item.mcp",
    note: "workshop.detail.note.mcp",
  },
  tool: {
    icon: "terminal",
    group: "workshop.detail.group.tool",
    badge: "workshop.detail.item.tool",
    note: "workshop.detail.note.tool",
  },
  rule: {
    icon: "file",
    group: "workshop.detail.group.rule",
    badge: "workshop.detail.item.rule",
    note: "workshop.detail.note.rule",
  },
  contextLayer: {
    icon: "layers",
    group: "workshop.detail.group.contextLayer",
    badge: "workshop.detail.item.contextLayer",
    note: "workshop.detail.note.contextLayer",
  },
  workbench: {
    icon: "box",
    group: "workshop.detail.group.workbench",
    badge: "workshop.detail.item.workbench",
    note: "workshop.detail.note.workbench",
  },
  skin: {
    icon: "palette",
    group: "workshop.detail.group.skin",
    badge: "workshop.detail.item.skin",
    note: "workshop.detail.note.skin",
  },
  intro: {
    icon: "sparkles",
    group: "workshop.detail.group.intro",
    badge: "workshop.detail.item.intro",
    note: "workshop.detail.note.intro",
  },
  app: {
    icon: "terminal",
    group: "workshop.detail.group.app",
    badge: "workshop.detail.item.app",
    note: "workshop.detail.note.app",
  },
};
