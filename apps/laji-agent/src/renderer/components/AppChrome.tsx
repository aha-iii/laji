// Top app chrome: File/View menus. Full-width drag region (window controls on the right).
// The brand lives in the sidebar head (Sidebar.tsx) so it shares a row with the topbar.
// 右端「皮肤」快切按钮：全局壳层控件位（窗口控制 overlay 左侧），点击弹出 SkinQuickPopover。

import { AppMenuBar, type AppMenuBarProps } from "./AppMenuBar";
import { Icon } from "@nerve-ext/webview/components/Icon";
import { useT } from "../i18n";

export type AppChromeProps = AppMenuBarProps & {
  /** 顶栏右端皮肤快切入口；不传则不渲染该按钮。 */
  onSkin?(): void;
  /** 皮肤弹层是否打开：按钮点亮成选中态。 */
  skinOpen?: boolean;
  /** 顶栏右端外观快切入口（字号/字重/指针）；不传则不渲染该按钮。 */
  onAppearance?(): void;
  /** 外观弹层是否打开。 */
  appearanceOpen?: boolean;
  /** 顶栏右端通知入口（活动栏那颗铃铛搬到这儿）；不传则不渲染该按钮。 */
  onNotifications?(): void;
  /** 未读数：>0 时铃铛右上角出一个红点（不显示条数），数值只进 tooltip。 */
  noticeUnread?: number;
  /** 通知中心是否正显示：铃铛点亮，再点一次就是收起。 */
  notificationsOpen?: boolean;
};

export function AppChrome({
  onSkin,
  skinOpen,
  onAppearance,
  appearanceOpen,
  onNotifications,
  noticeUnread = 0,
  notificationsOpen = false,
  ...menuProps
}: AppChromeProps) {
  const t = useT();
  return (
    <header className="nd-app-chrome">
      <AppMenuBar {...menuProps} />
      <span className="spacer" />
      {onNotifications ? (
        <button
          type="button"
          className={`nd-chrome-bell ${notificationsOpen ? "open" : ""}`}
          title={noticeUnread > 0 ? `${t("notif.title")} · ${noticeUnread}` : t("notif.title")}
          aria-label={t("notif.title")}
          aria-expanded={notificationsOpen}
          onClick={onNotifications}
        >
          <Icon name="bell" size={18} />
          {/* 只提示「有未读」，具体条数交给通知中心和 tooltip。 */}
          {noticeUnread > 0 ? <span className="nd-chrome-bell-dot" /> : null}
        </button>
      ) : null}
      {onAppearance ? (
        <button
          type="button"
          className={`nd-chrome-appearance ${appearanceOpen ? "open" : ""}`}
          title={t("cmd.appearance")}
          aria-label={t("cmd.appearance")}
          aria-expanded={appearanceOpen}
          onClick={onAppearance}
        >
          <Icon name="palette" size={18} />
        </button>
      ) : null}
      {onSkin ? (
        <button
          type="button"
          className={`nd-chrome-skin ${skinOpen ? "open" : ""}`}
          title={t("cmd.skin")}
          aria-label={t("cmd.skin")}
          aria-expanded={skinOpen}
          onClick={onSkin}
        >
          <Icon name="shirt" size={18} />
        </button>
      ) : null}
    </header>
  );
}
