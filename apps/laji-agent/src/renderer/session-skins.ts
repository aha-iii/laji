/**
 * 会话页（换骨）注册表。
 *
 * `@laji/ui/skins` 只提供元数据与契约，组件实现留在 apps 层：`TerminalSessionView`
 * 依赖内置 `ChatView`（apps 层组件），放进共享包会形成 `apps → skins → apps` 的
 * 反向依赖。这里把两者组装成一个完整的 `WorkbenchSkinPackage`。
 */

import type { ComponentProps, ComponentType } from "react";
import type { SessionViewProps } from "@laji/ui/session-view-types";
import type { WorkbenchSkinPackage } from "@laji/ui/skins";
import { foodSkin, mysticSkin, studioSkin, terminalSkin } from "@laji/ui/skins";
import type { WorkbenchSkin } from "../shared/settings";
import { ChatView } from "./components/ChatView";
import { Sidebar } from "./components/Sidebar";
import { FoodSessionView } from "./components/food/FoodSessionView";
import { FoodSidebar } from "./components/food/FoodSidebar";
import { MysticSessionView } from "./components/mystic/MysticSessionView";
import { MysticSidebar } from "./components/mystic/MysticSidebar";
import { TerminalSessionView } from "./components/terminal/TerminalSessionView";
import { TtySidebar } from "./components/terminal/TtySidebar";
import { StudioSessionView } from "./studio/StudioSessionView";
import { StudioSidebar } from "./studio/StudioSidebar";
import { packSkeletonFor } from "./skin-packs-client";

const TERMINAL: WorkbenchSkinPackage = { ...terminalSkin, sessionView: TerminalSessionView };
const MYSTIC: WorkbenchSkinPackage = { ...mysticSkin, sessionView: MysticSessionView };
const FOOD: WorkbenchSkinPackage = { ...foodSkin, sessionView: FoodSessionView };
const STUDIO: WorkbenchSkinPackage = { ...studioSkin, sessionView: StudioSessionView };

const REGISTRY: Partial<Record<WorkbenchSkin, WorkbenchSkinPackage>> = {
  terminal: TERMINAL,
  mystic: MYSTIC,
  food: FOOD,
  studio: STUDIO,
};

/**
 * 皮肤 id → 实际使用的骨架 id。
 *
 * 内置皮肤用自身；皮肤包用包清单声明的 `skeleton`（CSS 由包注入、DOM 由骨架出），
 * 未声明 / 未知骨架回落 default（内置 ChatView）。这样包不携带组件代码，也能获得
 * 与内置组件皮肤一致的结构。
 */
function skeletonIdFor(skin: WorkbenchSkin): WorkbenchSkin {
  if (skin in REGISTRY) return skin;
  const declared = packSkeletonFor(skin);
  return declared !== undefined && declared in REGISTRY ? (declared as WorkbenchSkin) : "default";
}

/**
 * 当前皮肤对应的会话页实现。
 *
 * 没有注册 `sessionView` 的皮肤（含 `default`）回落到内置 `ChatView`，因此切回
 * `default` 一定恢复成改动前的界面。
 */
export function sessionViewFor(skin: WorkbenchSkin): ComponentType<SessionViewProps> {
  return REGISTRY[skeletonIdFor(skin)]?.sessionView ?? ChatView;
}

/**
 * 该皮肤是否把「首页」也画在会话页里。
 *
 * 造梦（studio）的会话页自己排首页：我的剧 / 资产和主体 / 脚本 / 成片都在
 * `StudioSessionView` 里，不依赖内置开屏页。它没有会话时也得挂会话页，否则一块通用的
 * 「需要帮助吗」会顶在暗色玻璃皮上，看着就像皮肤掉了。
 */
export function skinHostsHomeInSession(skin: WorkbenchSkin): boolean {
  return skeletonIdFor(skin) === "studio";
}

/** 壳层侧栏槽位：皮肤自带则替换内置 Sidebar，否则回落。props 契约与内置 Sidebar 完全一致。 */
export function sidebarFor(skin: WorkbenchSkin): ComponentType<ComponentProps<typeof Sidebar>> | null {
  switch (skeletonIdFor(skin)) {
    case "terminal":
      return TtySidebar;
    case "mystic":
      return MysticSidebar;
    case "food":
      return FoodSidebar;
    case "studio":
      return StudioSidebar;
    default:
      return null;
  }
}
