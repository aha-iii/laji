/** Keys already warned about — a missing handler must not spam during render. */
const warned = new Set<string>();

/** Report a host that forgot to wire a decision callback (once per key). */
export function warnMissingDecisionOnce(key: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(
    `[laji-ui] 宿主未提供 ${key}，交互卡片退化为只读/点击无响应；检查 RunDetailModal 等调用点是否漏传。`,
  );
}

/**
 * Fallback for decision callbacks that are optional on `ConversationProps`. Without a handler the
 * card still renders as clickable and silently swallows the click (the sub-agent detail modal bug),
 * so the fallback must be loud in dev instead of a bare `() => undefined`.
 */
export function missingDecision(name: string): () => void {
  return () => warnMissingDecisionOnce(name);
}
