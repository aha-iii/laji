import { listWriteToolPaths, toolCategory } from "@laji/client-core/shared/args";
import type { RunItem } from "@laji/client-core/shared/model";

/** One completed write tool call, deduped by path (last write wins). */
export interface WriteToolEntry {
  callId: string;
  path: string;
  toolName: string;
  argumentsJson: string;
  approvalPreview?: string;
  output?: string;
  writePreview?: string;
  failed: boolean;
}

/** Collect write tools for end-of-run Cursor-style diff stack (stable path order). */
export function collectWriteToolEntries(items: RunItem[]): WriteToolEntry[] {
  const order: string[] = [];
  const byPath = new Map<string, WriteToolEntry>();

  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (toolCategory(item.toolName) !== "write") continue;
    if (item.state === "running" || item.state === "awaiting") continue;

    const paths = listWriteToolPaths(item.toolName, item.argumentsJson);
    if (paths.length === 0) continue;

    for (const path of paths) {
      const entry: WriteToolEntry = {
        callId: item.callId,
        path,
        toolName: item.toolName,
        argumentsJson: item.argumentsJson,
        approvalPreview: item.approval?.preview,
        output: item.output,
        writePreview: item.writePreview,
        failed: item.state === "failed",
      };

      if (!byPath.has(path)) order.push(path);
      byPath.set(path, entry);
    }
  }

  return order.map((p) => byPath.get(p)!);
}
