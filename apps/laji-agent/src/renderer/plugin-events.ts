/**
 * `laji-plugin://` 客户端插件的事件出口。
 *
 * 插件跑在渲染层、只有 DOM 可用；审批 / 提问 / 错误 / 计划这些「不处理就跑不下去」
 * 的事件本来只活在 React 状态里。这里给它们一个极小的发布订阅：
 * App 在状态变化时 `publish`，插件 `apply(ctx)` 用 `ctx.events.on` 收；
 * 晚加载的插件用 `recent()` 补一遍，否则会漏掉「已经在等」的那一条。
 *
 * 只做转发，不做策略：哪个事件该发哪个渠道由插件自己决定（它有自己的设置面板）。
 */

export type PluginEventKind = "approval" | "questions" | "error" | "plan";

export interface PluginEvent {
  kind: PluginEventKind;
  /** 毫秒时间戳。 */
  at: number;
  runId: string;
  /** 审批 / 提问 / 计划用 callId；错误用 `code#序号`（同一 run 可能报多次）。 */
  callId: string;
  /** 一句话标题，推送正文第一行直接用它。 */
  title: string;
  /** 细节：命令 / 问题 / 错误摘要 / 计划。 */
  detail: string;
  /** 跨会话待办才有会话名；当前会话是 null。 */
  sessionTitle: string | null;
}

export type PluginEventHandler = (event: PluginEvent) => void;

const listeners = new Set<{ kind: PluginEventKind | "*"; handler: PluginEventHandler }>();
/**
 * 已分发过的事件键。
 * 待办每次状态刷新都会重算一遍，不去重就是「一条审批推 40 次」。
 */
const seen = new Set<string>();
const RECENT_CAP = 40;
const recent: PluginEvent[] = [];

function keyOf(event: PluginEvent): string {
  return `${event.kind}:${event.runId}:${event.callId}`;
}

/** 订阅一类事件（`"*"` = 全部）；返回取消函数。 */
export function onPluginEvent(kind: PluginEventKind | "*", handler: PluginEventHandler): () => void {
  const entry = { kind, handler };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

/**
 * 分发一条事件。同键只发一次；`force` 留给手动重发和测试。
 * 返回是否真的发给了监听者（去重命中时 false）。
 */
export function publishPluginEvent(event: PluginEvent, force = false): boolean {
  const key = keyOf(event);
  if (!force && seen.has(key)) return false;
  seen.add(key);
  recent.push(event);
  if (recent.length > RECENT_CAP) recent.splice(0, recent.length - RECENT_CAP);
  for (const entry of [...listeners]) {
    if (entry.kind !== "*" && entry.kind !== event.kind) continue;
    try {
      entry.handler(event);
    } catch {
      /* 一个插件抛错不能拖断另一个插件 */
    }
  }
  return true;
}

/** 最近事件，按产生顺序。 */
export function recentPluginEvents(): PluginEvent[] {
  return [...recent];
}

/** 清空去重表与历史：只给测试和「插件重装」用。 */
export function resetPluginEvents(): void {
  seen.clear();
  recent.length = 0;
}
