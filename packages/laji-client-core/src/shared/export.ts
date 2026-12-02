// Session share export: build a redacted snapshot from `ConversationState` and
// render a self-contained read-only HTML page for web links.

import { renderShareHtmlFromConversation, renderShareHtmlFromSnapshot } from "../share/share-html";
import type { ConversationState, RunItem, RunView } from "./model";

/** Versioned payload stored by share servers and control-api. */
export interface SessionShareSnapshot {
  version: 1;
  title: string;
  workspaceName: string;
  sharedAtMs: number;
  runs: SessionShareRun[];
}

export interface SessionShareRun {
  runId: string;
  prompt: string;
  mode: string | null;
  modelId: string | null;
  status: string;
  createdAtMs: number;
  items: SessionShareItem[];
  error: { code: string; message: string } | null;
}

export type SessionShareItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; toolName: string; state: string; summary: string }
  | { kind: "error"; code: string; message: string }
  | { kind: "note"; text: string };

export interface BuildShareSnapshotOptions {
  workspaceName: string;
  /** Max characters per tool output snippet; 0 = omit tool bodies. Default 4000. */
  maxToolOutputChars?: number;
  /** Include model reasoning blocks. Default false. */
  includeReasoning?: boolean;
}

const DEFAULT_TOOL_OUTPUT = 4_000;

/** Derive a short title from the first user prompt in the session. */
export function sessionShareTitle(conversation: ConversationState, maxChars = 60): string {
  const first = conversation.runs[0]?.prompt.trim();
  if (!first) return "Laji session";
  const oneLine = first.replace(/\s+/g, " ");
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

/** Build a redacted snapshot suitable for public sharing. */
export function buildSessionShareSnapshot(
  conversation: ConversationState,
  opts: BuildShareSnapshotOptions,
): SessionShareSnapshot | null {
  if (conversation.runs.length === 0) return null;
  const maxTool = opts.maxToolOutputChars ?? DEFAULT_TOOL_OUTPUT;
  return {
    version: 1,
    title: sessionShareTitle(conversation),
    workspaceName: opts.workspaceName || "workspace",
    sharedAtMs: Date.now(),
    runs: conversation.runs.map((run) => toShareRun(run, maxTool, opts.includeReasoning === true)),
  };
}

function toShareRun(run: RunView, maxToolOutput: number, includeReasoning: boolean): SessionShareRun {
  const items: SessionShareItem[] = [{ kind: "user", text: run.prompt }];
  for (const item of run.items) {
    const mapped = mapItem(item, maxToolOutput, includeReasoning);
    if (mapped) items.push(mapped);
  }
  if (run.error) {
    items.push({ kind: "error", code: run.error.code, message: run.error.message });
  }
  return {
    runId: run.runId,
    prompt: run.prompt,
    mode: run.mode,
    modelId: run.modelId,
    status: run.status,
    createdAtMs: run.createdAtMs,
    items,
    error: run.error,
  };
}

function mapItem(item: RunItem, maxToolOutput: number, includeReasoning: boolean): SessionShareItem | null {
  switch (item.kind) {
    case "assistant":
      return item.text.trim() ? { kind: "assistant", text: item.text } : null;
    case "reasoning":
      return includeReasoning && item.text.trim()
        ? { kind: "note", text: `[reasoning]\n${item.text}` }
        : null;
    case "tool":
      return {
        kind: "tool",
        toolName: redactPaths(item.toolName),
        state: item.state,
        summary: truncate(redactPaths(item.output), maxToolOutput),
      };
    case "error":
      return { kind: "error", code: item.code, message: item.message };
    case "plan":
      return item.planMarkdown.trim()
        ? { kind: "note", text: `[plan]\n${item.planMarkdown}` }
        : null;
    case "subagent":
      return { kind: "note", text: `[subagent ${item.subagentKind}] ${item.task}` };
    case "mcpConnectorExcluded":
      return { kind: "note", text: `[skipped tool] ${item.toolName}: ${item.reason}` };
    case "modelFallback":
      return {
        kind: "note",
        text: `[model fallback] ${item.fromModel} → ${item.toModel}: ${item.reason}`,
      };
    case "contextCompacted":
      return {
        kind: "note",
        text: `[context compacted] ${item.messagesBefore} → ${item.messagesAfter} messages`,
      };
    case "checkpointRestored":
      return { kind: "note", text: `[checkpoint restored] ${item.checkpointId}` };
    case "memoryWritten":
      return { kind: "note", text: `[memory ${item.action} · ${item.outcome}] ${item.note}` };
    case "filesChanged":
      if (item.isSummary && item.files.length > 0) {
        const names = item.files.map((f) => redactPaths(f.path)).join(", ");
        return { kind: "note", text: `[files changed] ${names}` };
      }
      return null;
    default:
      return null;
  }
}

/** Replace absolute filesystem paths with basenames in shared text. */
export function redactPaths(text: string): string {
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

function truncate(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/** Safe default filename for shared HTML (no path separators). */
export function sessionShareFilename(title: string): string {
  const base =
    title
      .replace(/[/\\?%*:|"<>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "nerve-session";
  return `${base}.html`;
}

export interface RenderShareHtmlOptions {
  locale?: "en" | "zh-CN";
}

/** Build a self-contained HTML document from the current conversation. */
export function buildSessionShareHtml(
  conversation: ConversationState,
  opts: BuildShareSnapshotOptions & RenderShareHtmlOptions,
): string | null {
  const snapshot = buildSessionShareSnapshot(conversation, opts);
  return snapshot ? renderShareHtml(snapshot, conversation, opts) : null;
}

/** Self-contained HTML mirroring the in-app Laji chat layout. */
export function renderShareHtml(
  snapshot: SessionShareSnapshot,
  conversation?: ConversationState,
  opts: RenderShareHtmlOptions = {},
): string {
  const locale = opts.locale ?? "zh-CN";
  if (conversation && conversation.runs.length > 0) {
    return renderShareHtmlFromConversation(snapshot, conversation, { locale });
  }
  return renderShareHtmlFromSnapshot(snapshot, { locale });
}
