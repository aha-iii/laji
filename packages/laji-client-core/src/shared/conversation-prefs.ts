export type ConversationUsageSummary = "auto" | "always" | "never";

const USAGE = new Set<ConversationUsageSummary>(["auto", "always", "never"]);

/** 时间线渲染档：远端已结束轮次的处理方式。 */
export type ConversationRenderMode = "full" | "window" | "fold";

const RENDER_MODE = new Set<ConversationRenderMode>(["full", "window", "fold"]);

/** `full` 是缺省回退：组件缺 prop 时行为与加窗口化之前完全一致。 */
export function normalizeConversationRenderMode(
  raw: unknown,
  fallback: ConversationRenderMode,
): ConversationRenderMode {
  return typeof raw === "string" && RENDER_MODE.has(raw as ConversationRenderMode)
    ? (raw as ConversationRenderMode)
    : fallback;
}

export function normalizeConversationUsageSummary(
  raw: unknown,
  fallback: ConversationUsageSummary,
): ConversationUsageSummary {
  return typeof raw === "string" && USAGE.has(raw as ConversationUsageSummary)
    ? (raw as ConversationUsageSummary)
    : fallback;
}

/**
 * Controls token / duration row under each run (`RunFooter` in shared chat UI).
 *
 * 运行中的轮次另有道硬门槛，在 `Conversation` 侧（`showClosingChrome`）：收尾行只属于整轮的终态
 * （续跑段与锚点同一行渲染，运行中就渲染会把上一段的收尾压在实时行下面）。于是三档实际只剩
 * 「显示 / 不显示」之别：`always` 与 `auto` 在终态轮上取值相同。
 */
export function shouldShowInChatUsageSummary(
  mode: ConversationUsageSummary | undefined,
  terminal: boolean,
): boolean {
  const m = mode ?? "auto";
  if (m === "never") return false;
  if (m === "always") return true;
  return terminal;
}
