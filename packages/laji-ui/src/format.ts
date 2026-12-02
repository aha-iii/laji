// Display helpers (no business logic).

import type { RunStatus } from "@laji/client-core/shared/events";
import type { RunView, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import type { MessageKey } from "./i18n";

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

/** Wall-clock elapsed for a run header (metrics → endedAt → live now). */
export function runElapsedMs(run: RunView, nowMs: number = Date.now()): number {
  if (run.metrics?.wallMs && run.metrics.wallMs > 0) return run.metrics.wallMs;
  if (run.endedAtMs && run.endedAtMs > run.createdAtMs) return run.endedAtMs - run.createdAtMs;
  return Math.max(0, nowMs - run.createdAtMs);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sameDay ? hm : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${hm}`;
}

/** 气泡动作行的「开始时间」：当天只给 HH:mm；跨天补全年月日与时分秒，免得只看到 09:15 认不出是哪天。 */
export function formatRunStart(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return formatDateTime(ms);
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss`（消耗栏「Run 开始时间」用，排序友好、跨天无歧义）。 */
export function formatDateTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** Exact token count for tooltips / inspector (Run footer scheme H). */
export function formatTokensExact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return Math.round(n).toLocaleString();
}

/** Catalogue key for a run status; components render it through `t()`. */
export function statusKey(s: RunStatus): MessageKey {
  switch (s) {
    case "created":
      return "status.created";
    case "executing":
      return "status.executing";
    case "awaiting":
      return "status.awaiting";
    case "completed":
      return "status.completed";
    case "failed":
      return "status.failed";
    case "cancelled":
      return "status.cancelled";
    default:
      return "status.unknown";
  }
}

/**
 * Label for runs listed under「运行中的任务」: once CreateRun returns they are active work,
 * not composer queue — map `created` to the executing copy.
 */
export function activeRunStatusKey(s: RunStatus): MessageKey {
  if (s === "created") return "status.executing";
  return statusKey(s);
}

/** CSS status token for active-task chrome (`run-status-*` modifiers). */
export function activeRunStatusClass(s: RunStatus): RunStatus {
  return s === "created" ? "executing" : s;
}

/** Catalogue key for composer tool surface (`UiToolSurface`). */
export function toolSurfaceKey(surface: UiToolSurface): MessageKey {
  switch (surface) {
    case "auto":
      return "surface.auto";
    case "chat":
      return "surface.chat";
    case "code":
      return "surface.code";
  }
}

/** Catalogue key for a composer mode (`UiMode`). */
export function modeKey(mode: UiMode): MessageKey {
  switch (mode) {
    case "ask":
      return "mode.ask";
    case "auto":
      return "mode.auto";
    case "readonly":
      return "mode.readonly";
    case "plan":
      return "mode.plan";
    case "debug":
      return "mode.debug";
  }
}

/** `L12` for a single line, `L12-24` for a range. */
export function selectionRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

/** First non-empty line of a prompt, truncated for task list previews. */
export function promptPreview(prompt: string, max = 120): string {
  const line = prompt.split("\n").find((l) => l.trim() !== "") ?? prompt;
  const trimmed = line.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}
