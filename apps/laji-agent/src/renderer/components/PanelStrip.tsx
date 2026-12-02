// Right-edge activity bar (`nd-panel-strip`), VS Code activity-bar style.
//
// Unlike the IDE's tool-window bar this one is *permanent*: it renders even when the
// right tool window is collapsed, so every tool sits one click away instead of the
// panel having to be open first. Buttons are toggles — the icon of the tool window
// that is currently docked collapses it, any other icon swaps the panel content.
// The VCS pair at the bottom drives the bottom drawer (Commit / Git log) and follows
// the same click-again-to-collapse rule. The trailing ✕ (collapse both + hide the
// bar) is kept wired but currently not rendered — SHOW_HIDE_BAR_BUTTON below.

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { onGitChanged } from "../git-events";
import { isConflictStatus } from "./fileChip";
import type { DrawerTab, PanelTab } from "../state/desktop";

export type StripItem =
  | {
      kind: "panel";
      id: PanelTab;
      labelKey: "panel.changes" | "panel.files" | "panel.terminal" | "panel.tree" | "panel.notifications";
      icon: IconName;
    }
  | { kind: "drawer"; id: DrawerTab; labelKey: "panel.gitLog" | "panel.commit" | "panel.conflicts"; icon: IconName };

// 目录（tree）面板不在活动栏上：它经「视图 → 目录」菜单和命令面板打开，
// 活动栏只保留文件 / 终端 / 变更三个工具窗口。
export const STRIP_ITEMS: StripItem[] = [
  { kind: "panel", id: "files", labelKey: "panel.files", icon: "file" },
  { kind: "panel", id: "terminal", labelKey: "panel.terminal", icon: "terminal" },
  { kind: "panel", id: "changes", labelKey: "panel.changes", icon: "diff" },
  // 通知中心不在这条栏上了：铃铛搬到顶栏右端（外观/皮肤旁边），
  // 紧贴窗口控制按钮，比右缘竖栏更好找。
  // VCS trio docked at the bottom of the bar: Conflicts, Commit, then Git log
  // anchoring the bottom (the drawer's own tab order mirrors this).
  { kind: "drawer", id: "conflicts", labelKey: "panel.conflicts", icon: "warning" },
  { kind: "drawer", id: "commit", labelKey: "panel.commit", icon: "commitLogo" },
  { kind: "drawer", id: "log", labelKey: "panel.gitLog", icon: "gitLogo" },
];

/** A tool is lit only while its own window is actually showing. */
export function stripItemActive(
  item: StripItem,
  panelOpen: boolean,
  tab: PanelTab,
  drawerTab: DrawerTab | null,
): boolean {
  return item.kind === "panel" ? panelOpen && tab === item.id : drawerTab === item.id;
}

interface Props {
  tab: PanelTab;
  panelOpen: boolean;
  /** `null` while the bottom drawer is collapsed. */
  drawerTab: DrawerTab | null;
  /** Tool-window button — the caller decides whether this opens, swaps or collapses. */
  onTab(tab: PanelTab): void;
  onDrawerTab(tab: DrawerTab): void;
  /** The trailing ✕: collapse both windows and hide the bar (View menu brings it back). */
  onCollapseAll(): void;
  /** 末尾的插件按钮：点开/收起右下的插件工具条（里面是各插件自己交出的入口）。 */
  pluginOpen: boolean;
  onPluginToggle(): void;
}

export function PanelStrip(props: Props) {
  const t = useT();
  /** Roving focus across the bar's tools (arrow keys / Home / End). */
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  /** Activity-bar badges (IDEA/VS Code style): uncommitted files on the Commit
   *  icon, unresolved conflicts on the Conflicts icon. Both numbers come from ONE
   *  `git status` — the porcelain rows already mark unmerged files, so asking
   *  `git:unmergedFiles` as well doubled the process spawns this badge costs every
   *  cycle. The cycle is also what keeps the snapshot the panels read warm: the
   *  cache TTL is a little shorter than this interval on purpose. */
  const [counts, setCounts] = useState<{ changes: number; conflicts: number } | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const st = await window.nerve.invoke("git:status", {});
        if (!alive) return;
        const changes = st.changes ?? [];
        setCounts({
          changes: changes.length,
          conflicts: changes.filter((c) => isConflictStatus(c.status)).length,
        });
      } catch {
        if (alive) setCounts(null);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 10_000);
    const off = onGitChanged(() => void load());
    return () => {
      alive = false;
      window.clearInterval(timer);
      off();
    };
  }, []);

  /** Badge count for one tool, or undefined when it should stay clean. */
  const badgeFor = (item: StripItem): number | undefined => {
    if (counts === null) return undefined;
    const n = item.id === "commit" ? counts.changes : item.id === "conflicts" ? counts.conflicts : 0;
    return n > 0 ? n : undefined;
  };

  const isActive = useCallback(
    (item: StripItem) => stripItemActive(item, props.panelOpen, props.tab, props.drawerTab),
    [props.panelOpen, props.tab, props.drawerTab],
  );

  const activate = useCallback(
    (item: StripItem) => {
      if (item.kind === "panel") props.onTab(item.id);
      else props.onDrawerTab(item.id);
    },
    [props.onTab, props.onDrawerTab],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const last = STRIP_ITEMS.length - 1;
      const current = STRIP_ITEMS.findIndex((item) => isActive(item));
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      let next = -1;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = last;
      else if (step !== 0) {
        const from = current >= 0 ? current : step > 0 ? -1 : 0;
        next = (from + step + STRIP_ITEMS.length) % STRIP_ITEMS.length;
      }
      if (next < 0) return;
      const target = STRIP_ITEMS[next];
      if (target === undefined) return;
      e.preventDefault();
      activate(target);
      btnRefs.current[next]?.focus();
    },
    [activate, isActive],
  );

  // With every window collapsed nothing is lit; keep the first tool reachable by Tab.
  const anyActive = STRIP_ITEMS.some((item) => isActive(item));

  const renderButton = (item: StripItem, index: number) => {
    const active = isActive(item);
    const label = t(item.labelKey);
    const badge = badgeFor(item);
    return (
      <button
        key={`${item.kind}:${item.id}`}
        ref={(el) => {
          btnRefs.current[index] = el;
        }}
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={badge === undefined ? label : `${label} (${badge})`}
        data-tip={badge === undefined ? label : `${label} · ${badge}`}
        tabIndex={active || (!anyActive && index === 0) ? 0 : -1}
        className={`nd-strip-btn ${active ? "active" : ""}`}
        onClick={() => activate(item)}
      >
        <Icon name={item.icon} size={22} />
        {badge === undefined ? null : <span className="nd-strip-badge">{badge > 99 ? "99+" : badge}</span>}
      </button>
    );
  };

  // ✕ = collapse both windows + hide the whole bar（View 菜单 / 顶栏面板按钮可唤回）。
  // 功能保留，暂不在 UI 上显示——恢复显示时把这个开关改回 true 即可。
  const SHOW_HIDE_BAR_BUTTON = false;

  // 活动栏右下角的插件按钮：功能保留，暂不显示（2026-11-08），恢复时改回 true。
  const SHOW_PLUGIN_BUTTON = false;

  return (
    <nav
      className="nd-panel-strip"
      role="tablist"
      aria-orientation="vertical"
      aria-label={t("panel.toggle")}
      onKeyDown={onKeyDown}
    >
      {STRIP_ITEMS.map((item, index) => (item.kind === "panel" ? renderButton(item, index) : null))}
      {/* Top group grows, VCS pair docks at the bottom of the bar — activity-bar layout. */}
      <span className="nd-panel-strip-spacer" />
      {STRIP_ITEMS.map((item, index) => (item.kind === "drawer" ? renderButton(item, index) : null))}
      {/* 插件：插件自己不占活动栏的格子，一格按钮装下所有入口，点开才是插件工具条。
          功能保留，暂不在 UI 上显示（插件中心改从别处进入）——恢复显示时把这个开关改回 true。 */}
      {SHOW_PLUGIN_BUTTON && (
        <button
          type="button"
          className={`nd-strip-btn ${props.pluginOpen ? "active" : ""}`}
          aria-expanded={props.pluginOpen}
          aria-label={t("pluginTray.title")}
          data-tip={t("pluginTray.title")}
          /* 点这一下只做开合：浮层的「点空白处关闭」认得这个标记，不会把刚开的又关掉。 */
          data-plugin-tray-toggle=""
          onClick={props.onPluginToggle}
        >
          <Icon name="plug" size={22} />
        </button>
      )}
      {SHOW_HIDE_BAR_BUTTON && (
        <>
          <span className="nd-strip-gap" aria-hidden="true" />
          <button
            type="button"
            className="nd-strip-btn nd-strip-btn--close"
            aria-label={t("panel.hideBar")}
            data-tip={t("panel.hideBar")}
            onClick={props.onCollapseAll}
          >
            <Icon name="x" size={15} />
          </button>
        </>
      )}
    </nav>
  );
}
