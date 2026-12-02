// In-window File / View menus (Cursor-style). Mirrors native menu.ts commands.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { TtyMarkLogo } from "./terminal/TtyChrome";

export interface AppMenuBarProps {
  /** terminal 皮肤：菜单栏左端渲染磷光原子环品牌槽位，其余皮肤不渲染。 */
  tty?: boolean;
  /** Left session / workspace sidebar. */
  sessionNavOpen: boolean;
  /** In-chat turn gutter (scheme A). */
  turnNavOpen: boolean;
  floatToolRailOpen: boolean;
  panelOpen: boolean;
  /** Right-edge tool activity bar (目录/文件/终端/变更/提交/Git strip). */
  activityStripOpen: boolean;
  /** Agent 主窗口内为 false，不展示「打开 Agent 窗口」。 */
  showOpenAgent?: boolean;
  onOpenFolder(): void;
  onScreenshot(): void;
  onPalette(): void;
  onOpenEditor(): void;
  onOpenAgent?(): void;
  onSettings(): void;
  onToggleSessionNav(): void;
  onToggleTurnNav(): void;
  onToggleFloatToolRail(): void;
  onToggleActivityStrip(): void;
  onTogglePanel(): void;
  onShowTerminal(): void;
  onShowTree(): void;
  onContactUs(): void;
  onKeyboardShortcuts(): void;
  /** Help → 检查更新：打开检查弹窗（弹窗自己触发 updater:check）。 */
  onCheckUpdate(): void;
  /** 菜单里「检查更新」右端的版本号；未知则不显示。 */
  appVersion?: string;
  /** Unpackaged / dev shell only — shows the Developer menu. */
  devMode?: boolean;
  onReloadUi?(): void;
  onForceReloadUi?(): void;
  onToggleDevTools?(): void;
  onOpenLogs?(): void;
}

type MenuId = "file" | "view" | "developer" | "help";

interface MenuItemDef {
  id: string;
  labelKey: MessageKey;
  shortcut?: string;
  /** 右端的灰字提示（如版本号）；和快捷键不同，不可按。 */
  hint?: string;
  checked?: boolean;
  separator?: boolean;
  onClick?(): void;
}

export function AppMenuBar(props: AppMenuBarProps) {
  const t = useT();
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpenMenu(null);
    setAnchor(null);
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onOutside, true), 0);
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(id);
      document.removeEventListener("mousedown", onOutside, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openMenu, close]);

  const fileItems: MenuItemDef[] = [
    { id: "openFolder", labelKey: "menu.file.openFolder", shortcut: "Ctrl+O", onClick: props.onOpenFolder },
    { id: "screenshot", labelKey: "cmd.screenshot", shortcut: "Ctrl+Alt+S", onClick: props.onScreenshot },
    { id: "palette", labelKey: "menu.palette", shortcut: "Ctrl+K", onClick: props.onPalette },
    { id: "sep0", labelKey: "menu.palette", separator: true },
    { id: "editor", labelKey: "cmd.openEditorWindow", shortcut: "Ctrl+Shift+E", onClick: props.onOpenEditor },
    ...(props.showOpenAgent && props.onOpenAgent
      ? ([
          { id: "agent", labelKey: "cmd.openAgentWindow", shortcut: "Ctrl+Shift+A", onClick: props.onOpenAgent },
        ] satisfies MenuItemDef[])
      : []),
    { id: "sep1", labelKey: "menu.palette", separator: true },
    { id: "settings", labelKey: "cmd.settings", shortcut: "Ctrl+,", onClick: props.onSettings },
  ];

  const viewItems: MenuItemDef[] = [
    {
      id: "sessionNav",
      labelKey: "menu.view.sessionList",
      shortcut: "Ctrl+B",
      checked: props.sessionNavOpen,
      onClick: props.onToggleSessionNav,
    },
    {
      id: "turnNav",
      labelKey: "menu.view.turnNav",
      checked: props.turnNavOpen,
      onClick: props.onToggleTurnNav,
    },
    ...(props.devMode
      ? ([
          {
            id: "floatTools",
            labelKey: "menu.view.floatTools",
            shortcut: "Ctrl+Shift+L",
            checked: props.floatToolRailOpen,
            onClick: props.onToggleFloatToolRail,
          },
        ] satisfies MenuItemDef[])
      : []),
    {
      id: "panel",
      labelKey: "cmd.togglePanel",
      shortcut: "Ctrl+J",
      checked: props.panelOpen,
      onClick: props.onTogglePanel,
    },
    {
      id: "activityStrip",
      labelKey: "menu.view.activityBar",
      checked: props.activityStripOpen,
      onClick: props.onToggleActivityStrip,
    },
    { id: "sep1", labelKey: "cmd.newTask", separator: true },
    { id: "terminal", labelKey: "cmd.showTerminal", onClick: props.onShowTerminal },
    { id: "tree", labelKey: "cmd.showTree", onClick: props.onShowTree },
    ...(props.devMode
      ? ([
          { id: "sepDev", labelKey: "menu.dev.reload", separator: true },
          { id: "reloadUi", labelKey: "menu.dev.reload", shortcut: "Ctrl+R", onClick: props.onReloadUi },
          { id: "forceReloadUi", labelKey: "menu.dev.forceReload", shortcut: "Ctrl+Shift+R", onClick: props.onForceReloadUi },
          { id: "devtools", labelKey: "menu.dev.devtools", shortcut: "F12", onClick: props.onToggleDevTools },
        ] satisfies MenuItemDef[])
      : []),
  ];

  const developerItems: MenuItemDef[] = [
    { id: "reload", labelKey: "menu.dev.reload", shortcut: "Ctrl+R", onClick: props.onReloadUi },
    { id: "forceReload", labelKey: "menu.dev.forceReload", shortcut: "Ctrl+Shift+R", onClick: props.onForceReloadUi },
    { id: "sep0", labelKey: "menu.dev.reload", separator: true },
    { id: "devtools", labelKey: "menu.dev.devtools", shortcut: "F12", onClick: props.onToggleDevTools },
    { id: "logs", labelKey: "menu.dev.openLogs", onClick: props.onOpenLogs },
  ];

  const helpItems: MenuItemDef[] = [
    { id: "palette", labelKey: "menu.palette", shortcut: "Ctrl+K", onClick: props.onPalette },
    { id: "keyboardShortcuts", labelKey: "help.keyboardShortcuts.menu", shortcut: "Ctrl+Shift+/", onClick: props.onKeyboardShortcuts },
    { id: "sep0", labelKey: "menu.palette", separator: true },
    { id: "contactUs", labelKey: "help.contactUs.menu", onClick: props.onContactUs },
    {
      id: "checkUpdate",
      labelKey: "help.checkUpdate.menu",
      hint: props.appVersion ? `v${props.appVersion}` : undefined,
      onClick: props.onCheckUpdate,
    },
  ];

  const open = (menu: MenuId, el: HTMLElement) => {
    if (openMenu === menu) {
      close();
      return;
    }
    const rect = el.getBoundingClientRect();
    setAnchor({ left: rect.left, top: rect.bottom + 2 });
    setOpenMenu(menu);
  };

  const items =
    openMenu === "file"
      ? fileItems
      : openMenu === "view"
        ? viewItems
        : openMenu === "developer"
          ? developerItems
          : openMenu === "help"
            ? helpItems
            : [];

  const activate = (item: MenuItemDef) => {
    if (item.separator || !item.onClick) return;
    close();
    item.onClick();
  };

  return (
    <>
      <div className="nd-menubar" ref={rootRef} role="menubar">
        {props.tty ? (
          <span className="tty-chrome-logo" aria-hidden="true">
            <TtyMarkLogo />
            <span className="tty-chrome-logo-word">LAJI</span>
          </span>
        ) : null}
        <button
          type="button"
          className={`nd-menu-trigger${openMenu === "file" ? " open" : ""}`}
          role="menuitem"
          aria-haspopup="true"
          aria-expanded={openMenu === "file"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            open("file", e.currentTarget);
          }}
        >
          {t("menu.file")}
        </button>
        <button
          type="button"
          className={`nd-menu-trigger${openMenu === "view" ? " open" : ""}`}
          role="menuitem"
          aria-haspopup="true"
          aria-expanded={openMenu === "view"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            open("view", e.currentTarget);
          }}
        >
          {t("menu.view")}
        </button>
        {props.devMode ? (
          <button
            type="button"
            className={`nd-menu-trigger${openMenu === "developer" ? " open" : ""}`}
            role="menuitem"
            aria-haspopup="true"
            aria-expanded={openMenu === "developer"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              open("developer", e.currentTarget);
            }}
          >
            {t("menu.dev")}
          </button>
        ) : null}
        <button
          type="button"
          className={`nd-menu-trigger${openMenu === "help" ? " open" : ""}`}
          role="menuitem"
          aria-haspopup="true"
          aria-expanded={openMenu === "help"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            open("help", e.currentTarget);
          }}
        >
          {t("menu.help")}
        </button>
      </div>
      {openMenu && anchor
        ? createPortal(
            <div
              ref={dropdownRef}
              className="nd-menu-dropdown"
              style={{ left: anchor.left, top: anchor.top }}
              role="menu"
            >
              {items.map((item) =>
                item.separator ? (
                  <div key={item.id} className="nd-menu-sep" role="separator" />
                ) : (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className="nd-menu-item"
                    onClick={(e) => {
                      e.stopPropagation();
                      activate(item);
                    }}
                  >
                    <span className="nd-menu-item-label">
                      {item.checked ? <span className="nd-menu-check">✓</span> : null}
                      {t(item.labelKey)}
                    </span>
                    {item.shortcut ? <span className="nd-menu-shortcut">{item.shortcut}</span> : null}
                    {item.hint ? <span className="nd-menu-shortcut">{item.hint}</span> : null}
                  </button>
                ),
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
