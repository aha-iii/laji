import { desktopSummary } from "./desktop-summary";
import type { WebviewI18n } from "./i18n";
import { listWriteToolPaths, summarizeArgs, toolDisplayLabel, toolCategory, toolTargetPath } from "@laji/client-core/shared/args";
import { parseUnknownToolFromFailure } from "@laji/client-core/shared/tool-failure";
import type { RunItem, ToolItem } from "@laji/client-core/shared/model";
import {
  isSpawnSubagentToolName,
  isSubagentControlToolName,
  parseSubagentControlChildRunId,
} from "@laji/client-core/shared/subagent-spawn";
import { isDaemonRestartedFailure } from "@laji/client-core/shared/run-continue";
import type { StreamLineData } from "./activity-stream-group";
import { countThoughtUnits } from "./cursor-stream";
import { isProtocolPlaceholderAssistantText } from "./timeline-segments";
import { resolveWritePreview, resolveWritePreviewForPath } from "./file-change-preview";
import { showFailedToolArgDetail } from "./tool-failure-format";

function failedUnknownToolLine(
  item: ToolItem,
  t: WebviewI18n["t"],
): StreamLineData | null {
  const unknownWire = parseUnknownToolFromFailure(item.output);
  if (!unknownWire) return null;
  return {
    key: item.id,
    kind: "tool-plain",
    label: t("stream.toolUnknown", { tool: toolDisplayLabel(unknownWire, t) }),
    detail: t("stream.toolUnknownHint"),
    faded: false,
    failed: true,
    tool: item,
  };
}

function failedToolLabel(
  label: string,
  failed: boolean,
  t: WebviewI18n["t"],
): string {
  if (!failed) return label;
  return t("stream.toolCallFailed", { tool: label });
}

function pushWriteStreamLines(
  out: StreamLineData[],
  item: ToolItem,
  opts: { running: boolean; failed: boolean },
): boolean {
  const paths = listWriteToolPaths(item.toolName, item.argumentsJson);
  if (paths.length === 0) {
    // Arguments are still streaming in (`ToolArgsStreaming`): a `write_file` body is tens of
    // kilobytes of JSON, so `tool_started` — and with it the path — can be a minute away. Show the
    // row now, with an empty path, so the timeline has a live「写入中」row instead of going blank.
    if (opts.running && item.argsStreaming) {
      out.push({
        key: item.id,
        kind: "tool-write",
        path: "",
        preview: "",
        failed: false,
        running: true,
        tool: item,
      });
      return true;
    }
    return false;
  }

  const fullPreview = resolveWritePreview(
    item.toolName,
    item.argumentsJson,
    item.approval?.preview,
    item.output,
    item.writePreview,
  );

  if (paths.length === 1) {
    out.push({
      key: item.id,
      kind: "tool-write",
      path: paths[0]!,
      preview: fullPreview,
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
      preview: resolveWritePreviewForPath(
        item.toolName,
        item.argumentsJson,
        path,
        item.approval?.preview,
        item.output,
        item.writePreview,
      ),
      failed: opts.failed,
      running: opts.running,
      tool: item,
    });
  });
  return true;
}

/** Parent is blocked on spawn/wait_subagent or a child subagent is still running. */
function isThoughtSupersededBySubagentWork(allItems: RunItem[], thoughtIdx: number): boolean {
  let sawDelegation = false;
  for (let i = thoughtIdx + 1; i < allItems.length; i++) {
    const later = allItems[i]!;
    if (later.kind === "reasoning") return false;
    if (later.kind === "assistant" && later.text.trim()) return false;
    if (later.kind === "subagent") {
      sawDelegation = true;
      if (later.status === "executing" || later.status === "created" || later.status === "awaiting") {
        return true;
      }
      continue;
    }
    if (later.kind === "tool") {
      if (isSpawnSubagentToolName(later.toolName)) {
        sawDelegation = true;
        if (later.state === "running" || later.state === "awaiting") return true;
        continue;
      }
      if (later.toolName === "builtin:wait_subagent" && later.state === "running") return true;
    }
  }
  if (!sawDelegation) return false;
  const spawnBlocking = allItems.some(
    (i) => i.kind === "tool" && isSpawnSubagentToolName(i.toolName) && i.state === "running",
  );
  const subagentRunning = allItems.some(
    (i) =>
      i.kind === "subagent" &&
      (i.status === "executing" || i.status === "created" || i.status === "awaiting"),
  );
  const waitBlocking = allItems.some(
    (i) => i.kind === "tool" && i.toolName === "builtin:wait_subagent" && i.state === "running",
  );
  // Async spawn returns immediately; SubagentStarted can lag behind spawn tool output.
  const detachedChildRunning = allItems.some(
    (i) =>
      i.kind === "tool" &&
      isSpawnSubagentToolName(i.toolName) &&
      i.state === "ok" &&
      /\bRunning\]/i.test(i.output),
  );
  return spawnBlocking || subagentRunning || waitBlocking || detachedChildRunning;
}

/** Thought rows spin only while still the timeline tail; delegation/tools supersede them. */
function thoughtTailLive(item: RunItem, allItems: RunItem[], terminal: boolean): boolean {
  if (terminal) return false;
  if (item.kind !== "reasoning" && item.kind !== "assistant") return false;
  const idx = allItems.findIndex((i) => i.id === item.id);
  if (idx < 0) return false;
  if (isThoughtSupersededBySubagentWork(allItems, idx)) return false;
  const last = allItems[allItems.length - 1];
  return last?.id === item.id;
}

export interface BuildStreamLinesOptions {
  /**
   * When true, drop the final assistant row from the stream (it is shown in the answer bubble).
   * In-progress runs must leave this false so interim planning prose between tools stays visible.
   */
  omitFinalAssistant?: boolean;
  /** Full run timeline for tail detection when `items` is a segment slice. Defaults to `items`. */
  allItems?: RunItem[];
  /** Run reached a terminal status — no thought row stays live. */
  terminal?: boolean;
  /** Plan build renders TodoPanel after PlanCard; skip inline stream anchor. */
  suppressTodoPanelAnchor?: boolean;
  /** 中断原因已经并进 Pause 行时不重复渲染 daemon 重启的灰记录。 */
  suppressDaemonRestartRow?: boolean;
  /** Shared across stream segments — only one TodoPanel anchor per run timeline. */
  todoPanelAnchor?: { anchored: boolean };
  /** Prose absorbed by Plan harness — omit from Think / interim rows. */
  suppressAssistantIds?: ReadonlySet<string>;
}

/** Keep the last wait_subagent row per child_run_id (agent often waits twice). */
function lastWaitSubagentToolIds(items: RunItem[]): Set<string> {
  const lastByChild = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "tool" || item.toolName !== "builtin:wait_subagent") continue;
    const childRunId = parseSubagentControlChildRunId(item.argumentsJson);
    if (childRunId) lastByChild.set(childRunId, item.id);
  }
  return new Set(lastByChild.values());
}

function shouldShowWaitSubagentControl(item: ToolItem, lastWaitIds: Set<string>): boolean {
  if (!lastWaitIds.has(item.id)) return false;
  const body = item.output.trim();
  if (item.state === "ok" && body === "") return false;
  if (item.state === "failed" && /already completed/i.test(body)) return false;
  return true;
}

/** Map run items to raw activity-stream rows before thought coalescing / explore folding. */
export function buildStreamLines(
  items: RunItem[],
  now: number,
  finalAssistantId: string | null,
  t: WebviewI18n["t"],
  _tn: (key: string, n: number) => string,
  opts: BuildStreamLinesOptions = {},
): StreamLineData[] {
  const omitFinalAssistant = opts.omitFinalAssistant ?? false;
  const allItems = opts.allItems ?? items;
  const terminal = opts.terminal ?? false;
  const suppressTodoPanelAnchor = opts.suppressTodoPanelAnchor ?? false;
  const suppressDaemonRestartRow = opts.suppressDaemonRestartRow ?? false;
  const todoPanelAnchor = opts.todoPanelAnchor;
  const suppressAssistantIds = opts.suppressAssistantIds;
  const skipTodoPanelAnchor =
    suppressTodoPanelAnchor || todoPanelAnchor?.anchored === true;
  const lastWaitIds = lastWaitSubagentToolIds(allItems);
  const out: StreamLineData[] = [];
  let todoPanelAnchored = false;
  /** 同一轮可能有多条 daemon 重启收尾记录（error event + 转录），只留第一行。 */
  let daemonRestartRowEmitted = false;

  for (const item of items) {
    if (item.kind === "assistant") {
      if (suppressAssistantIds?.has(item.id)) continue;
      if (omitFinalAssistant && item.id === finalAssistantId) continue;
      const text = item.text.trim();
      if (text.length === 0 || isProtocolPlaceholderAssistantText(text)) continue;
      const words = countThoughtUnits(text);
      if (words === 0) continue;
      out.push({
        key: item.id,
        kind: "interim",
        words,
        text,
        live: thoughtTailLive(item, allItems, terminal),
      });
      continue;
    }

    if (item.kind === "error") {
      // daemon 重启判死的那条不是任务失败（`daemon_restarted`），暂停行负责给「继续」。
      // 但不能整条丢掉：暂停行读的是 `run.error` / `streamError`，历史回放或懒加载拿不到
      // 那两个字段时，时间线上就一条提示都没有 —— 用户看到的是「会话突然结束、什么都没有」。
      // 留一行灰记录兜底；暂停行出现时它是补充，没出现时它是唯一线索。同一轮只留一条。
      if (isDaemonRestartedFailure(item.code, item.message)) {
        if (suppressDaemonRestartRow || daemonRestartRowEmitted) continue;
        daemonRestartRowEmitted = true;
      }
      out.push({ key: item.id, kind: "error", item });
      continue;
    }

    if (item.kind === "reasoning") {
      const words = countThoughtUnits(item.text);
      const tailLive = thoughtTailLive(item, allItems, terminal);
      if (words === 0 && !tailLive) continue;
      out.push({
        key: item.id,
        kind: "reasoning",
        words,
        text: item.text,
        live: tailLive,
        startedAtMs: item.startedAtMs,
      });
      continue;
    }

    if (item.kind === "todoStarted") {
      // 待办必须先有卡片：`update_todos` 行不在本条时间线里（裁剪 / 回放 / 跨片段）时，
      // 用这一步合成锚点，卡片仍然出现在第一行「开始待办」之前。
      if (!skipTodoPanelAnchor && !todoPanelAnchored) {
        todoPanelAnchored = true;
        if (todoPanelAnchor) todoPanelAnchor.anchored = true;
        out.push({
          key: `${item.id}-todo-panel`,
          kind: "todo-panel-anchor",
          startedTodo: { todoId: item.todoId, content: item.content },
        });
      }
      out.push({
        key: item.id,
        kind: "todo-started",
        content: item.content,
        todoId: item.todoId,
      });
      continue;
    }

    // 一步「没有开始行就完成了」（模型跳步 / 续跑里出场即完成）：补一条终态行，
    // 否则卡片里有这一步、时间线上却找不到它，看着像步骤凭空消失。
    if (item.kind === "todoFinished") {
      // 与 todoStarted 同口径：本条时间线里没有 update_todos 行时，这一步也能锚住卡片。
      if (!skipTodoPanelAnchor && !todoPanelAnchored) {
        todoPanelAnchored = true;
        if (todoPanelAnchor) todoPanelAnchor.anchored = true;
        out.push({
          key: `${item.id}-todo-panel`,
          kind: "todo-panel-anchor",
          startedTodo: { todoId: item.todoId, content: item.content },
        });
      }
      out.push({
        key: item.id,
        kind: "todo-finished",
        content: item.content,
        todoId: item.todoId,
        status: item.status,
      });
      continue;
    }

    // Context compaction — one quiet activity row (Compact · tokens before → after · −N%).
    if (item.kind === "contextCompacted") {
      out.push({
        key: item.id,
        kind: "compact",
        beforeTokens: item.beforeTokens,
        afterTokens: item.afterTokens,
        strippedImages: item.strippedImages,
        downsampledImages: item.downsampledImages,
        omittedImagePaths: item.omittedImagePaths,
      });
      continue;
    }

    // Memory write — one row per fact; the row replaces the raw Tool fallback for builtin:remember family.
    if (item.kind === "memoryWritten") {
      out.push({
        key: item.id,
        kind: "memory",
        action: item.action,
        outcome: item.outcome,
        note: item.note,
        entryId: item.entryId,
        reason: item.reason,
      });
      continue;
    }

    // FilesChanged summary lives in StreamRunChanges above the run footer — not inline.

    if (item.kind !== "tool") continue;
    if (item.toolName === "builtin:ask_questions") {
      // Questions harness / composer dock — no Tool · ask_questions row.
      continue;
    }
    // Mode switch renders via ModeSwitchActivity from the modeSwitch item, not raw tool JSON.
    if (item.toolName === "builtin:switch_mode") continue;
    // Memory tools render via the memoryWritten event row (Memory · 写入/删除/编辑记忆).
    if (
      item.toolName === "builtin:remember" ||
      item.toolName === "builtin:forget_memory" ||
      item.toolName === "builtin:correct_memory"
    ) {
      continue;
    }
    if (item.toolName === "builtin:update_todos") {
      if (!skipTodoPanelAnchor) {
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
          if (todoPanelAnchor) todoPanelAnchor.anchored = true;
          out.push({
            key: `${item.id}-todo-panel`,
            kind: "todo-panel-anchor",
            tool: item,
          });
        }
      }
      continue;
    }
    // Delegate section renders spawn + child runs; skip raw spawn tool rows.
    if (isSpawnSubagentToolName(item.toolName)) continue;
    if (isSubagentControlToolName(item.toolName)) {
      if (item.toolName === "builtin:wait_subagent") {
        if (!shouldShowWaitSubagentControl(item, lastWaitIds)) continue;
      } else {
        const body = item.output.trim();
        if (item.state === "ok" && body === "") continue;
      }
      out.push({
        key: item.id,
        kind: "subagent-control",
        tool: item,
        live: item.state === "running",
        failed: item.state === "failed",
      });
      continue;
    }
    const cat = toolCategory(item.toolName);
    const desktop = desktopSummary(item.toolName, item.argumentsJson, t);
    const summary = desktop?.detail ?? summarizeArgs(item.toolName, item.argumentsJson);
    const path = toolTargetPath(item.toolName, item.argumentsJson);
    const label = desktop?.label ?? toolDisplayLabel(item.toolName, t);
    const failed = item.state === "failed";

    if (failed) {
      const unknownLine = failedUnknownToolLine(item, t);
      if (unknownLine) {
        out.push(unknownLine);
        continue;
      }
    }

    const approvalPending = item.state === "awaiting" || item.approval?.decision === "pending";
    if (approvalPending) {
      if (desktop) {
        out.push({
          key: item.id,
          kind: "desktop-live",
          tool: item,
          live: false,
          failed: false,
          elapsedMs: Math.max(0, now - item.startedAtMs),
        });
        continue;
      }
      if (cat === "write" && pushWriteStreamLines(out, item, { running: false, failed: false })) {
        continue;
      }
      if (cat === "shell") {
        out.push({ key: item.id, kind: "tool-shell-pending", tool: item });
        continue;
      }
      out.push({ key: item.id, kind: "tool-harness-pending", tool: item });
      continue;
    }

    if (desktop) {
      out.push({
        key: item.id,
        kind: "desktop-live",
        tool: item,
        live: item.state === "running",
        failed,
        elapsedMs: Math.max(0, now - item.startedAtMs),
      });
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
      const preview = resolveWritePreview(
        item.toolName,
        item.argumentsJson,
        item.approval?.preview,
        item.output,
        item.writePreview,
      );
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
        detail: failed
          ? showFailedToolArgDetail(summary, item.argumentsJson)
            ? summary
            : path
              ? basename(path)
              : undefined
          : path
            ? basename(path)
            : summary,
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
        detail: failed && !showFailedToolArgDetail(summary, item.argumentsJson) ? undefined : summary,
        faded: item.state === "ok",
        failed,
        tool: item,
      });
      continue;
    }

    out.push({
      key: item.id,
      kind: "tool-plain",
      label: failedToolLabel(label, failed, t),
      detail: failed
        ? showFailedToolArgDetail(summary, item.argumentsJson)
          ? summary
          : path
        : summary || path,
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

/** Plan markers: bullets, numbered items, 第 N 步 / Step N. */
const PLAN_LINE_RE = /(^|\n)\s{0,3}([-*+•]\s|\d{1,2}[.)、]\s|第\s*\d+\s*步|Step\s*\d+)/;

/** Reasoning / argument connectives: prose that argues or explains, not just announces. */
const THINK_CONNECTIVE_RE =
  /(因为|所以|因此|不过|但是|然而|问题是|原因是|结论|分析|思路|方案|建议|考虑到|首先|其次|再者|接下来|另外|判断|权衡|风险|前提|because|therefore|however|the issue|the reason|analysis|trade-?off|first,|second,|next,|I need to|I should|I'll need|suggests|so the|which means)/i;

/** One-line block structure (heading / table row / fence) — never a one-liner note. */
const BLOCK_LINE_RE = /^(#{1,6}\s|\||```)/;

/** Markdown emphasis, inline code, quote, link — the row is showing something, not announcing. */
const RICH_TEXT_RE = /[*`|>[\]]/;

/** A Note is at most this wide (~30 汉字 / 60 latin chars). */
const NOTE_MAX_VISUAL_LEN = 60;

/**
 * Decide whether mid-run assistant prose renders as a Think row (collapsible
 * "thinking") or a Note row (one-line narration).
 *
 * Inverted default: prose is Think unless it is provably a one-line announcement.
 * For models without a reasoning channel this prose *is* the thinking — measured on
 * real sessions, the previous length-first rule (>240 raw chars / blank line /
 * heading) labelled 73% of mid-run prose as Note and a whole run typically showed
 * 0–1 Think rows, so analysis, findings and plans were all filed under "Note".
 *
 * A row stays a Note only when every one of these holds:
 *   · single line, no structure (heading / table / fence) and no list or step marker
 *   · no reasoning connective (因为 / 但是 / because / however / the issue …)
 *   · no markdown emphasis, inline code, quote or link
 *   · at most one sentence
 *   · ≤ 60 visual width (CJK glyphs count 2, so ≈ 30 汉字)
 * Everything else — multi-line, analytical, structured, rich or simply longer —
 * is Think.
 */
export function isHeavyAssistantText(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (t.includes("\n")) return true;
  if (BLOCK_LINE_RE.test(t)) return true;
  if (PLAN_LINE_RE.test(t)) return true;
  if (THINK_CONNECTIVE_RE.test(t)) return true;
  if (RICH_TEXT_RE.test(t)) return true;
  if (sentenceCount(t) >= 2) return true;
  return proseVisualLength(t) > NOTE_MAX_VISUAL_LEN;
}

/**
 * Authority for the Think / Note split of a mid-run prose row, in order:
 *
 * 1. the model's declared reasoning capability — `true` means the run has a protocol-level
 *    reasoning channel, so this prose is narration and must never be relabelled as Think;
 *    `false` means the model has no channel and the prose really is its thinking;
 * 2. `undefined` (auto routing, replay, unknown id) — fall back to whether this run actually
 *    streamed a reasoning row.
 *
 * The runtime signal is deliberately the *fallback*, not the rule: it reads `false` until the
 * first reasoning delta lands, so letting it decide flips a long analysis paragraph from Think
 * to Note mid-stream and disagrees with itself across runs of the same model.
 */
export function reasoningCapableFor(
  declared: boolean | undefined,
  sawReasoningItem: boolean,
): boolean {
  return declared ?? sawReasoningItem;
}

/**
 * Width-aware prose length: CJK / fullwidth glyphs count 2 so a Chinese sentence
 * is not "half as long" as the same idea in English.
 */
function proseVisualLength(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += isWideGlyph(ch) ? 2 : 1;
  }
  return width;
}

function isWideGlyph(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) || // CJK radicals … unified ideographs
    (code >= 0xf900 && code <= 0xfaff) || // compatibility ideographs
    (code >= 0xfe30 && code <= 0xfe4f) || // CJK compatibility forms
    (code >= 0xff00 && code <= 0xff60) || // fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x3000 && code <= 0x303f) // CJK punctuation
  );
}

/**
 * Sentence count in both scripts. CJK terminators always count; latin periods only
 * before a new sentence (skips "e.g."), plus the final sentence's own terminator.
 */
function sentenceCount(text: string): number {
  const t = text.trim();
  if (t === "") return 0;
  const cjk = t.match(/[。！？]/g)?.length ?? 0;
  const latinMid = t.match(/[.!?](?=\s+["'([\]]?[A-Z])/g)?.length ?? 0;
  const latinEnd = /[.!?]$/.test(t) ? 1 : 0;
  return cjk + latinMid + latinEnd;
}
