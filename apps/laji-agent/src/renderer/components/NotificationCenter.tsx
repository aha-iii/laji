// Notification centre — the right tool window's `notifications` tab (IDEA parity:
// View → Tool Windows → Notifications). Reads the same store the balloons do, so
// a failure dismissed as a balloon is still here, and one handled here stops the
// balloon from ever lingering.
//
// Layout is IDEA's for the inbox tab (filter chips at the top, severity groups
// with a plain count, expandable detail, inline action links) and Kling's for the
// official tab (one continuous card stream: no chips, no group headers — official
// news is a feed, not a queue). Everything is keyboard reachable; the cards are
// buttons' siblings rather than nested buttons so a click on the body marks read
// without swallowing the ✕. Batch actions (mark all read / clear all) live behind
// the header's ⋮ instead of as inline links — same place IDEA keeps Clear All
// Notifications.

import { useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { ContextMenu } from "./ContextMenu";
import { openNotificationsWindow } from "../notifyWindow";
import {
  clearNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  newestFirst,
  removeNotification,
  unreadCount,
  useNoticeHistory,
  type NoticeChannel,
  type NoticeLevel,
  type NotifItem,
} from "../notify";

const ICON: Record<NoticeLevel, IconName> = {
  error: "warning",
  warning: "warning",
  info: "message",
  success: "check",
};

/** 顶部两个 tab：官方（产品自己发的）/ 互动（自己操作的回执）。 */
const CHANNELS: Array<[NoticeChannel, "notif.tabOfficial" | "notif.tabInteractive"]> = [
  ["official", "notif.tabOfficial"],
  ["interactive", "notif.tabInteractive"],
];

/** Group order mirrors severity, the same order IDEA lists its categories in. */
const GROUPS: Array<{ level: NoticeLevel; labelKey: "notif.groupError" | "notif.groupWarn" | "notif.groupInfo" | "notif.groupDone" }> = [
  { level: "error", labelKey: "notif.groupError" },
  { level: "warning", labelKey: "notif.groupWarn" },
  { level: "info", labelKey: "notif.groupInfo" },
  { level: "success", labelKey: "notif.groupDone" },
];

function timeLabel(t: ReturnType<typeof useT>, at: number): string {
  const diff = Date.now() - at;
  if (diff < 60_000) return t("notif.timeJustNow");
  if (diff < 3_600_000) return t("notif.timeMinutesAgo", { n: Math.floor(diff / 60_000) });
  const d = new Date(at);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  // 可灵那种「8 天前」：一个月以内都读相对时间，再早才落到日期。
  if (diff < 86_400_000) return t("notif.timeHoursAgo", { n: Math.floor(diff / 3_600_000) });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return t("notif.timeYesterday", { time: hhmm });
  if (diff < 30 * 86_400_000) return t("notif.timeDaysAgo", { n: Math.floor(diff / 86_400_000) });
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hhmm}`;
}

function Card({ item }: { item: NotifItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const icon = ICON[item.level];
  return (
    <div className={`nd-nc-card${item.read ? "" : " is-unread"}`} data-level={item.level} role="group" aria-label={item.title}>
      <span className="nd-nc-icon" aria-hidden>
        <Icon name={icon} size={18} />
      </span>
      <div className="nd-nc-main">
        <div className="nd-nc-title">
          {item.title}
          {item.count > 1 ? <span className="nd-nc-count">×{item.count}</span> : null}
        </div>
        {item.detail !== undefined ? (
          <div className={`nd-nc-detail${open ? " is-open" : ""}`}>{item.detail}</div>
        ) : null}
        <div className="nd-nc-meta">
          <span>{timeLabel(t, item.at)}</span>
          {item.detail !== undefined ? (
            <>
              <span className="nd-nc-sep">·</span>
              <button
                type="button"
                className="nd-nc-link"
                aria-expanded={open}
                onClick={() => setOpen((v) => !v)}
              >
                {open ? t("notif.collapse") : t("notif.expand")}
              </button>
            </>
          ) : null}
          {item.read ? null : (
            <>
              <span className="nd-nc-sep">·</span>
              <button type="button" className="nd-nc-link" onClick={() => markNotificationRead(item.id)}>
                {t("notif.markRead")}
              </button>
            </>
          )}
        </div>
        {item.action !== undefined ? (
          <div className="nd-nc-actions">
            <button
              type="button"
              className="nd-nc-btn is-primary"
              onClick={() => {
                markNotificationRead(item.id);
                item.action?.run();
              }}
            >
              {item.action.label}
            </button>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="nd-nc-x"
        title={t("notif.remove")}
        aria-label={t("notif.remove")}
        onClick={() => removeNotification(item.id)}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

export function NotificationCenter({ floating = false }: { floating?: boolean } = {}) {
  const t = useT();
  const items = useNoticeHistory();
  // 默认停在互动消息：日常 95% 的流量在这一栏，官方消息只在新版本/插件上新时才有。
  // 官方栏有新东西时，它的 tab 上会出现蓝点，不会因为不是默认页而错过。
  const [channel, setChannel] = useState<NoticeChannel>("interactive");
  // ⋮ menu anchor (viewport coords), IDEA's home for Clear All / Mark All Read.
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  // 再点一次 ⋮ 要收起：菜单自己在 document 上监听 click 并先关掉，
  // 若按钮的 click 再看 state 就永远读到「已打开」而重新打开，
  // 所以在按下时就记下「这一下是冲着已打开的菜单去的」。
  const menuToggle = useRef(false);
  const armToggle = () => {
    menuToggle.current = menuAt !== null;
  };
  const unread = unreadCount(items);

  // 相对时间要自己走：store 不变化时「刚刚」会一直停在刚刚。
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((v) => v + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const officialItems = useMemo(() => items.filter((n) => n.channel === "official"), [items]);
  const interactiveItems = useMemo(() => items.filter((n) => n.channel === "interactive"), [items]);
  const channelItems = channel === "official" ? officialItems : interactiveItems;
  const channelUnread: Record<NoticeChannel, number> = {
    official: unreadCount(officialItems),
    interactive: unreadCount(interactiveItems),
  };
  // 换 tab 不再有任何筛选状态：两个栏各自就是全部内容。
  const pickChannel = (next: NoticeChannel) => setChannel(next);

  const shown = useMemo(() => newestFirst(channelItems), [channelItems]);

  return (
    <div className="nd-nc" data-channel={channel}>
      <div className="nd-nc-head">
        <span className="nd-nc-heading">{t("notif.title")}</span>
        <div className="nd-nc-head-actions">
          {unread > 0 ? (
            // 可灵把「清除未读」提到头部；⋮ 里那条不删，⌨ 用户还是走菜单。
            <button
              type="button"
              className="nd-nc-readall"
              title={t("notif.markAllRead")}
              onClick={markAllNotificationsRead}
            >
              <Icon name="check" size={12} />
              {t("notif.markAllReadShort")}
            </button>
          ) : null}
          {/* IDEA puts the batch actions behind a ⋮ at the header's right end. */}
          <button
            type="button"
            className="nd-nc-more"
            aria-haspopup="menu"
            aria-expanded={menuAt !== null}
            aria-label={t("notif.more")}
            title={t("notif.more")}
            onPointerDown={(e) => {
              if (e.button === 0) armToggle();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") armToggle();
            }}
            onClick={(e) => {
              if (menuToggle.current) {
                menuToggle.current = false;
                setMenuAt(null);
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              setMenuAt({ x: Math.round(r.right), y: Math.round(r.bottom + 4) });
            }}
          >
            <Icon name="moreVertical" size={16} />
          </button>
        </div>
      </div>

      <div className="nd-nc-tabs" role="tablist" aria-label={t("notif.title")}>
        {CHANNELS.map(([id, key]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={channel === id}
            className={`nd-nc-tab${channel === id ? " is-on" : ""}`}
            onClick={() => pickChannel(id)}
          >
            {t(key)}
            {channelUnread[id] > 0 ? <i className="nd-nc-tab-dot" aria-hidden /> : null}
          </button>
        ))}
      </div>

      <div className="nd-nc-body">
        {shown.length === 0 ? (
          <div className="nd-nc-empty">
            <Icon name="bell" size={30} />
            <span>{channel === "official" ? t("notif.emptyOfficial") : t("notif.empty")}</span>
          </div>
        ) : channel === "official" ? (
          // 官方消息是「feed」不是「收件箱」：没有等级分组，按时间连续铺卡片。
          shown.map((item) => <Card key={item.id} item={item} />)
        ) : (
          GROUPS.map((group) => {
            const groupItems = shown.filter((n) => n.level === group.level);
            if (groupItems.length === 0) return null;
            return (
              <section key={group.level} className="nd-nc-group">
                <div className="nd-nc-group-label">
                  {t(group.labelKey)}
                  <span>{groupItems.length}</span>
                </div>
                {groupItems.map((item) => (
                  <Card key={item.id} item={item} />
                ))}
              </section>
            );
          })
        )}
      </div>

      <div className="nd-nc-foot">
        <span>{t("notif.footCount", { n: channelItems.length })}</span>
      </div>

      {menuAt === null ? null : (
        <ContextMenu
          x={menuAt.x}
          y={menuAt.y}
          onClose={() => setMenuAt(null)}
          items={[
            ...(floating
              ? []
              : [
                  {
                    id: "popout",
                    label: t("notif.showInWindow"),
                    icon: "externalLaunch" as const,
                    onClick: openNotificationsWindow,
                  },
                ]),
            {
              id: "readAll",
              label: t("notif.markAllRead"),
              icon: "check",
              disabled: unread === 0,
              onClick: markAllNotificationsRead,
            },
            {
              id: "clearAll",
              label: t("notif.clearAll"),
              icon: "trash",
              disabled: items.length === 0,
              onClick: clearNotifications,
            },
          ]}
        />
      )}
    </div>
  );
}
