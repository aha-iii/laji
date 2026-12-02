import { listWriteToolPaths, summarizeArgs, timelineToolLabel, toolCategory, toolTargetPath } from "../../shared/args";
import type { ReasoningItem, RunItem, ToolItem } from "../../shared/model";
import type { StreamLineData } from "./activity-stream-group";
import { countThoughtUnits } from "./cursor-stream";

function redactPathsLocal(text: string): string {
  if (!text) return text;
  return text
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|mnt|tmp|var)[^\s:]*\/)[^\s"'<>|]+/g, (m) => {
      const parts = m.replace(/\\/g, "/").split("/");
      return parts[parts.length - 1] || m;
    })
    .replace(/\b\/(?:Users|home|mnt)\/[^\s"'<>|]+/g, (m) => {
      const parts = m.split("/");
      return parts[parts.length - 1] || m;
    });
}

function writePreviewFromTool(item: ToolItem): string {
  const raw = item.writePreview || item.approval?.preview || item.output || "";
  return redactPathsLocal(raw);
}

function pushWriteStreamLines(
  out: StreamLineData[],
  item: ToolItem,
  opts: { running: boolean; failed: boolean },
): boolean {
  const paths = listWriteToolPaths(item.toolName, item.argumentsJson);
  if (paths.length === 0) return false;

  const preview = writePreviewFromTool(item);

  if (paths.length === 1) {
    out.push({
      key: item.id,
      kind: "tool-write",
      path: paths[0]!,
      preview,
      failed: opts.failed,
      running: opts.running,
      tool: item,
    });
    return true;
  }

  paths.forEach((path, index) => {
    out.push({
      key: `${item.id}-w${index}`,
      kind: "tool-write",
      path,
      preview,
      failed: opts.failed,
      running: opts.running,
      tool: item,
    });
  });
  return true;
}

/** Reasoning stays live until a tool or assistant message is appended after it. */
function reasoningItemLive(item: ReasoningItem, items: RunItem[]): boolean {
  const idx = items.findIndex((i) => i.id === item.id);
  if (idx < 0) return false;
  const last = items[items.length - 1];
  if (last?.id === item.id) return true;
  for (let i = idx + 1; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind === "tool" || it.kind === "assistant") return false;
  }
  return last?.kind === "reasoning";
}

export interface BuildStreamLinesOptions {
  /**
   * When true, drop the final assistant row from the stream (it is shown in the answer bubble).
   * In-progress runs must leave this false so interim planning prose between tools stays visible.
   */
  omitFinalAssistant?: boolean;
  /** Plan build renders TodoPanel after PlanCard; skip inline stream anchor. */
  suppressTodoPanelAnchor?: boolean;
}

/** Map run items to raw activity-stream rows before thought coalescing / explore folding. */
export function buildStreamLines(
  items: RunItem[],
  now: number,
  finalAssistantId: string | null,
  t: (key: string, vars?: Record<string, string | number>) => string,
  _tn: (key: string, n: number) => string,
  opts: BuildStreamLinesOptions = {},
): StreamLineData[] {
  const omitFinalAssistant = opts.omitFinalAssistant ?? false;
  const suppressTodoPanelAnchor = opts.suppressTodoPanelAnchor ?? false;
  const out: StreamLineData[] = [];
  let todoPanelAnchored = false;
  const lastId = items[items.length - 1]?.id;

  for (const item of items) {
    if (item.kind === "assistant") {
      if (omitFinalAssistant && item.id === finalAssistantId) continue;
      const text = item.text.trim();
      if (text.length === 0) continue;
      const words = countThoughtUnits(text);
      if (words === 0) continue;
      out.push({
        key: item.id,
        kind: "interim",
        words,
        text,
        live: lastId === item.id,
      });
      continue;
    }

    if (item.kind === "reasoning") {
      const words = countThoughtUnits(item.text);
      if (words === 0) continue;
      out.push({
        key: item.id,
        kind: "reasoning",
        words,
        text: item.text,
        live: reasoningItemLive(item, items),
        startedAtMs: item.startedAtMs,
      });
      continue;
    }

    if (item.kind !== "tool") continue;
    if (item.toolName === "builtin:ask_questions") {
      if (item.state === "running") {
        out.push({
          key: item.id,
          kind: "tool-running",
          label: t("stream.planPhase.clarifying"),
          detail: "",
          tool: item,
        });
      }
      continue;
    }
    if (item.toolName === "builtin:update_todos") {
      if (!suppressTodoPanelAnchor) {
        if (item.state === "running") {
          out.push({
            key: item.id,
            kind: "tool-running",
            label: t("stream.planPhase.creatingTodos"),
            detail: "",
            tool: item,
          });
        } else if ((item.state === "ok" || item.state === "failed") && !todoPanelAnchored) {
          todoPanelAnchored = true;
          out.push({
            key: `${item.id}-todo-panel`,
            kind: "todo-panel-anchor",
            tool: item,
          });
        }
      }
      continue;
    }
    const cat = toolCategory(item.toolName);
    const summary = summarizeArgs(item.toolName, item.argumentsJson);
    const path = toolTargetPath(item.toolName, item.argumentsJson);
    const label = timelineToolLabel(item.toolName);
    const failed = item.state === "failed";

    const approvalPending = item.state === "awaiting" || item.approval?.decision === "pending";
    if (approvalPending) {
      if (cat === "write" && pushWriteStreamLines(out, item, { running: false, failed: false })) {
        continue;
      }
      out.push({ key: item.id, kind: "approval", tool: item });
      continue;
    }

    if (cat === "shell") {
      if (item.state === "running") {
        out.push({
          key: item.id,
          kind: "tool-wait",
          elapsedMs: Math.max(0, now - item.startedAtMs),
          detail: summary || label,
          tool: item,
        });
      } else {
        out.push({
          key: item.id,
          kind: "tool-cmd",
          detail: summary || label,
          tool: item,
          failed,
        });
      }
      continue;
    }

    if (item.state === "running") {
      if (cat === "write" && pushWriteStreamLines(out, item, { running: true, failed: false })) {
        continue;
      }
      const runningLabel =
        cat === "read"
          ? t("stream.readFile")
          : cat === "write"
            ? t("stream.editFile")
            : cat === "search"
              ? t("stream.searching")
              : label;
      out.push({
        key: item.id,
        kind: "tool-running",
        label: runningLabel,
        detail: path ? basename(path) : summary,
        path: path ?? undefined,
        tool: item,
      });
      continue;
    }

    if (cat === "write") {
      if (pushWriteStreamLines(out, item, { running: false, failed })) {
        continue;
      }
      const preview = writePreviewFromTool(item);
      const singlePath = toolTargetPath(item.toolName, item.argumentsJson);
      if (singlePath && (preview !== "" || item.state === "ok" || item.state === "failed")) {
        out.push({
          key: item.id,
          kind: "tool-write",
          path: singlePath,
          preview,
          failed,
          running: false,
          tool: item,
        });
        continue;
      }
    }

    if (cat === "read") {
      out.push({
        key: item.id,
        kind: "tool-plain",
        label: failed ? t("stream.readFailed") : t("stream.readFile"),
        detail: path ? basename(path) : summary,
        path: path ?? undefined,
        faded: item.state === "ok",
        failed,
        tool: item,
      });
      continue;
    }

    if (cat === "search") {
      out.push({
        key: item.id,
        kind: "tool-plain",
        label: failed ? t("stream.searchFailed") : t("stream.searched"),
        detail: summary,
        faded: item.state === "ok",
        failed,
        tool: item,
      });
      continue;
    }

    out.push({
      key: item.id,
      kind: "tool-plain",
      label: failed ? `${label} · ${t("stream.failed")}` : label,
      detail: summary || path,
      path: path ?? undefined,
      faded: item.state === "ok",
      failed,
      tool: item,
    });
  }
  return out;
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
