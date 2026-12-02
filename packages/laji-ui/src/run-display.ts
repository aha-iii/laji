import type { RunItem } from "@laji/client-core/shared/model";

/** @deprecated Timeline no longer truncates; kept for callers that batch-reveal legacy UI. */
export const RUN_ITEMS_WINDOW = 150;

/** Full run timeline — no head truncation or "show earlier" control. */
export function visibleRunItemsForDisplay(
  items: RunItem[],
  _terminal?: boolean,
  _revealed?: number,
): { visible: RunItem[]; hiddenCount: number } {
  return { visible: items, hiddenCount: 0 };
}
