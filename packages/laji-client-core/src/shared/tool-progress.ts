import type { ToolItem } from "./model";

/** Human-readable progress line from daemon `ToolCallProgress` snapshots on a tool row. */
export function formatToolProgressLine(tool: ToolItem): string | undefined {
  const detail = tool.progressDetail?.trim();
  if (tool.progressTotal != null && tool.progressTotal > 0) {
    const done = tool.progressDone ?? 0;
    const total = tool.progressTotal;
    if (detail) return `${detail} (${done}/${total})`;
    return `${done}/${total}`;
  }
  return detail || undefined;
}
