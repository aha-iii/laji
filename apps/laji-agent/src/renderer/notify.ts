// Notification centre (IDEA's "Notifications" tool window): every notice the app
// raised, kept as history, with an unread bit the activity bar badges on.
//
// Two surfaces read this one store:
//   * `NotificationStack` — the bottom-right balloons, which only ever show
//     *unread errors*. They behave like IDEA's default `Balloon` popup: they
//     withdraw on their own after a few seconds, while the notice keeps its
//     unread bit and its history — unlike the toast, which takes the text with
//     it and leaves no record anywhere.
//   * `NotificationCenter` — the right tool window: full history, grouped by
//     severity, filterable, with each card's detail and inline action.
//
// Closing a balloon is *not* a delete any more: it marks the notice read, so the
// centre still has the record. `clearNotifications` is the only thing that
// throws history away (the centre's 「清空」).

import { useSyncExternalStore } from "react";

/** Severity, mapped to a colour + glyph in the centre and to the balloon border. */
export type NoticeLevel = "error" | "warning" | "info" | "success";

/** 消息来源：官方（版本更新、插件市场上新…）与互动（用户自己操作的回执：错误/警告/通知/完成）。
 *  通知中心顶部分为两个 tab，就是按这一维切分。 */
export type NoticeChannel = "official" | "interactive";

export interface NoticeAction {
  label: string;
  run: () => void;
}

export interface NotifItem {
  id: number;
  level: NoticeLevel;
  /** 官方消息 / 互动消息：中心顶部的两个 tab。 */
  channel: NoticeChannel;
  /** First line of the message — the stable, scannable part. */
  title: string;
  /** Remaining lines (git stderr details, hints) — clamped until expanded. */
  detail?: string;
  /** IDEA-style inline link under the message (e.g. "Resolve conflicts..."). */
  action?: NoticeAction;
  /** Identical consecutive messages collapse into this counter. */
  count: number;
  at: number;
  /** Balloon dismissed by hand *or* withdrawn by its timeout; read items only live in the centre. */
  read: boolean;
}

/** History is capped so a long session cannot grow it without bound. */
const MAX_ITEMS = 100;

/** Survives restart: IDEA's list is still there after a restart, ours should be too. */
const STORAGE_KEY = "laji.notifications.v1";

/**
 * Action callbacks are functions and cannot be serialised, so a restored notice keeps
 * its text but loses its button — a button from last session would point at a run that
 * no longer exists anyway.
 */
function loadPersisted(): NotifItem[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (n): n is NotifItem =>
          typeof n === "object" &&
          n !== null &&
          typeof (n as NotifItem).id === "number" &&
          typeof (n as NotifItem).title === "string" &&
          typeof (n as NotifItem).at === "number",
      )
      .map((n): NotifItem => ({
        ...n,
        count: n.count ?? 1,
        read: n.read === true,
        // 旧版本落盘的数据没有 channel：按互动消息还原，与当初产生它们的操作一致。
        channel: n.channel === "official" ? "official" : "interactive",
        action: undefined,
      }))
      .slice(-MAX_ITEMS);
  } catch {
    return [];
  }
}

function save(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Quota exhausted or storage disabled: history stays session-only, nothing breaks.
  }
}

let items: NotifItem[] = loadPersisted();
let seq = items.reduce((max, n) => Math.max(max, n.id), 0);
const listeners = new Set<() => void>();

function emit(): void {
  save();
  for (const l of listeners) l();
}

export function subscribeNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNotifications(): NotifItem[] {
  return items;
}

/** Push a notice of any severity. The first line becomes the title, the rest the detail.
 *  `channel` defaults to 互动消息 — every existing call site is a reply to something
 *  the user just did. 官方消息 only comes from code that speaks for the product. */
export function pushNotice(
  level: NoticeLevel,
  message: string,
  action?: NoticeAction,
  channel: NoticeChannel = "interactive",
): void {
  const text = message.trim();
  if (text === "") return;
  const [first, ...rest] = text.split("\n");
  // git stderr lines start with "error: " — the balloon title is already marked
  // by the red icon, so the redundant prefix is stripped (IDEA's titles are clean).
  const title = (first ?? text).trim().replace(/^error:\s+/i, "");
  const detail = rest.join("\n").trim();
  const latest = items[items.length - 1];
  // Same notice twice in a row (e.g. two clicks on a blocked button) → counter,
  // not a second card. It also goes unread again: the second occurrence is news.
  // Level is part of the identity — the same words as a warning and as an error
  // are two different notices, and an error must not vanish into a warning card.
  // A re-push without an action keeps the one already attached: the button that
  // says 「Resolve conflicts...」 must not disappear because a retry failed on
  // the fallback path.
  const sameIssue =
    latest !== undefined &&
    latest.channel === channel &&
    latest.level === level &&
    latest.title === title &&
    latest.detail === (detail === "" ? undefined : detail);
  if (sameIssue) {
    items = [
      ...items.slice(0, -1),
      { ...latest, action: action ?? latest.action, count: latest.count + 1, at: Date.now(), read: false },
    ];
    emit();
    return;
  }
  items = [
    ...items,
    {
      id: ++seq,
      level,
      channel,
      title,
      detail: detail === "" ? undefined : detail,
      action,
      count: 1,
      at: Date.now(),
      read: false,
    },
  ];
  if (items.length > MAX_ITEMS) items = items.slice(items.length - MAX_ITEMS);
  emit();
}

/** Push an error. Kept as the call sites' entry point — failures are the common case. */
export function pushNotification(message: string, action?: NoticeAction): void {
  pushNotice("error", message, action);
}

/** Balloon close: the notice stops being urgent but stays in the history. */
export function dismissNotification(id: number): void {
  markNotificationRead(id);
}

export function markNotificationRead(id: number): void {
  if (!items.some((n) => n.id === id && !n.read)) return;
  items = items.map((n) => (n.id === id ? { ...n, read: true } : n));
  emit();
}

export function markAllNotificationsRead(): void {
  if (items.every((n) => n.read)) return;
  items = items.map((n) => (n.read ? n : { ...n, read: true }));
  emit();
}

/** Drop one notice from the history entirely (the centre's per-card ✕). */
export function removeNotification(id: number): void {
  if (!items.some((n) => n.id === id)) return;
  items = items.filter((n) => n.id !== id);
  emit();
}

export function clearNotifications(): void {
  if (items.length === 0) return;
  items = [];
  emit();
}

/** Balloons: unread errors only, in push order (newest last). */
export function useNotifications(): NotifItem[] {
  return useSyncExternalStore(subscribeNotifications, getNotifications, getNotifications);
}

/** The centre: full history, newest first. */
export function useNoticeHistory(): NotifItem[] {
  return useNotifications();
}

/** Newest-first view of the history — what the centre renders. */
export function newestFirst(items: NotifItem[]): NotifItem[] {
  return [...items].reverse();
}

export function unreadCount(items: NotifItem[]): number {
  return items.reduce((n, item) => n + (item.read ? 0 : 1), 0);
}

/** 演示数据：一次把四种级别、带详情、带操作、重复计数的通知全建出来。
 *  命令面板里的「生成演示通知」和 `__lajiNotif.seedDemo()` 都调它。 */
export const seedDemo = (): void => {
    clearNotifications();
    const now = Date.now();
    const minutesAgo = (m: number) => {
      // 直接把 at 改到过去，原型里「刚刚 / N 分钟前 / 昨天」三种形态都能看到。
      const last = getNotifications();
      const item = last[last.length - 1];
      if (item === undefined) return;
      items = [...last.slice(0, -1), { ...item, at: now - m * 60_000 }];
      emit();
    };
    pushNotice(
      "error",
      "Git 拉取失败\nerror: Your local changes to the following files would be overwritten by merge:\n  src/server/mcp-starter/application.yml\n  src/server/mcp-router/pom.xml\nPlease commit your changes or stash them before you merge.\nAborting",
      { label: "解决冲突…", run: () => undefined },
    );
    minutesAgo(0);
    pushNotice(
      "error",
      "mcp-service 启动失败\n端口 8081 已被 java.exe (PID 18442) 占用。\njava.net.BindException: Address already in use: bind\n  at sun.nio.ch.Net.bind0(Native Method)\n  at org.apache.catalina.startup.Tomcat.init(Tomcat.java:412)",
      {
        label: "查看进程",
        run: () => undefined,
      },
    );
    minutesAgo(3);
    pushNotice("warning", "插件更新可用：MCP Router 0.9.3 → 1.0.0，包含 6 项修复。");
    minutesAgo(12);
    pushNotice("info", "发现中文（简体）语言包，界面可切换为中文。", {
      label: "启用中文并重启",
      run: () => undefined,
    });
    minutesAgo(14);
    pushNotice("info", "项目 SDK 未配置：recloud-one-mcp 未指定 JDK，代码补全和导航将受限。", {
      label: "配置 SDK",
      run: () => undefined,
    });
    minutesAgo(26);
    // 更新卡：点「下载」就走 updater:download，与侧栏那条更新条是同一条链路。
    // 它属于官方消息——产品自己发的，不是用户刚做的一个操作的回执。
    pushNotice("info", "发现新版本 2.0.14", { label: "下载", run: () => undefined }, "official");
    minutesAgo(40);
    pushNotice(
      "info",
      "插件市场上新 3 个官方插件\nMCP Router、Git 助手、终端增强，装完即用，无需重启。",
      { label: "打开插件市场", run: () => undefined },
      "official",
    );
    minutesAgo(240);
    pushNotice("success", "已合并 3 个提交：main ← feature/mcp-router，无冲突。", {
      label: "撤销合并",
      run: () => undefined,
    });
    minutesAgo(90);
    pushNotice("warning", "工作区磁盘剩余空间不足 5 GB：./node_modules 已占 3.2 GB。");
    minutesAgo(1_500);
    // 同一条错误连推三次 → 计数合并成一张卡。
    pushNotification("推送被拒绝\nerror: failed to push some refs to 'origin/main'");
    pushNotification("推送被拒绝\nerror: failed to push some refs to 'origin/main'");
    pushNotification("推送被拒绝\nerror: failed to push some refs to 'origin/main'");
    // 留一条已读的：对比「全部」与「未读」两个筛选、以及卡片未读点的有无。
    const pluginIndex = items.findIndex((n) => n.title.startsWith("插件更新可用"));
    const plugin = items[pluginIndex];
    if (plugin !== undefined) markNotificationRead(plugin.id);
  };

// 调试入口不只在 DEV 下挂：打包版里没有它就没法查看满列表的样子。
if (typeof window !== "undefined") {
  (window as unknown as { __lajiNotif?: unknown }).__lajiNotif = {
    push: pushNotification,
    pushNotice,
    seedDemo,
    read: markNotificationRead,
    readAll: markAllNotificationsRead,
    remove: removeNotification,
    clear: clearNotifications,
    list: getNotifications,
  };
}
