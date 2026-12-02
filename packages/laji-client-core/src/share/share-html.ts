import { displayWebUrl, toolCategory } from "../shared/args";
import type { TodoEntry } from "../shared/events";
import type { ConversationState, RunItem, RunView } from "../shared/model";
import { formatRunErrorModelLabel, isModelRelatedErrorCode } from "../shared/run-model-label";
import type { SessionShareItem, SessionShareRun, SessionShareSnapshot } from "../shared/export";

function redactPaths(text: string): string {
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
import { buildActivityStreamBlocks } from "./stream/activity-stream-pipeline";
import type { StreamBlock, StreamLineData } from "./stream/activity-stream-group";
import {
  exploreGroupTitle,
  exploreStepHits,
  exploreStepLabel,
  exploreStepPaths,
  isWebExploreLine,
  shellCommand,
  shellDescription,
  shellToolBadge,
  webExploreDetail,
} from "./stream-tool-labels";
import { buildTimelineSegments, shouldShowFinalAnswer } from "./timeline-segments";
import { loadSharePageCss } from "./share-css";
import { makeShareI18n, type ShareI18n, type ShareLocale } from "./share-i18n";

const CHEV = `<svg class="chev" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M6 4l4 4-4 4"/></svg>`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function truncate(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function renderMarkdownBlock(text: string): string {
  const escaped = escapeHtml(text);
  const withCode = escaped.replace(/```([\s\S]*?)```/g, (_m, code: string) => `<pre><code>${code.trim()}</code></pre>`);
  const withInline = withCode.replace(/`([^`]+)`/g, "<code>$1</code>");
  const paragraphs = withInline.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`);
  return paragraphs.join("\n");
}

function lastAssistantId(items: RunItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "assistant") return it.id;
  }
  return null;
}

function thoughtSummary(
  line: Extract<StreamLineData, { kind: "reasoning" | "interim" }>,
  i18n: ShareI18n,
): string {
  const { t, tn } = i18n;
  const brief = line.words <= 12;
  if (line.live) return t("stream.thinkingLive");
  if (line.durationMs !== undefined && line.durationMs > 0) {
    return tn("stream.thoughtFor", Math.max(1, Math.round(line.durationMs / 1000)));
  }
  return brief ? tn("stream.thoughtBriefly", line.words) : tn("stream.thoughtWords", line.words);
}

function renderThoughtLine(line: Extract<StreamLineData, { kind: "reasoning" | "interim" }>, i18n: ShareI18n): string {
  const trimmed = line.text.trim();
  if (!trimmed) return "";
  const summary = thoughtSummary(line, i18n);
  return `<details class="activity-stream-reasoning${line.live ? " live" : ""}" open>
  <summary><span>${escapeHtml(summary)}</span>${CHEV}</summary>
  <div class="activity-stream-thought-flat">${escapeHtml(trimmed)}</div>
</details>`;
}

function renderShellCard(
  line: Extract<StreamLineData, { kind: "tool-cmd" | "tool-wait" }>,
  i18n: ShareI18n,
): string {
  const command = redactPaths(shellCommand(line.tool));
  const description = shellDescription(line.tool);
  const output = redactPaths(line.tool.output || "");
  const failed = line.kind === "tool-cmd" ? line.failed : false;
  const title =
    description.trim() !== ""
      ? description.trim()
      : line.detail?.trim() !== ""
        ? line.detail!.trim()
        : failed
          ? i18n.t("stream.commandFailed")
          : i18n.t("stream.ranCommand");
  const badge = shellToolBadge(command);
  const showOutput = output.trim() !== "";
  return `<details class="shell-run-card${failed ? " shell-run-card-failed" : ""}" open>
  <summary class="shell-run-summary">${CHEV}<span class="shell-run-desc-text">${escapeHtml(title)}</span><span class="shell-run-tool-badge">${escapeHtml(badge)}</span></summary>
  <div class="shell-run-body">
    <div class="shell-run-command-block"><span class="shell-run-prompt">$</span><code class="shell-run-command-text">${escapeHtml(command)}</code></div>
    ${showOutput ? `<pre class="shell-run-output">${escapeHtml(output)}</pre>` : ""}
  </div>
</details>`;
}

function renderWebExploreBody(line: StreamLineData, i18n: ShareI18n): string {
  const web = webExploreDetail(line);
  if (!web) return "";
  const { t } = i18n;
  const meta = [
    web.query
      ? `<div class="explore-step-web-line"><span class="explore-step-web-k">${escapeHtml(t("stream.exploreWebQueryLabel"))}</span><span class="explore-step-web-v">${escapeHtml(web.query)}</span></div>`
      : "",
    web.url
      ? `<div class="explore-step-web-line"><span class="explore-step-web-k">${escapeHtml(t("stream.exploreWebUrlLabel"))}</span><a class="explore-step-web-v explore-step-web-link" href="${escapeHtml(web.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(web.url)}</a></div>`
      : "",
  ].join("");

  let results = "";
  if (web.searchHits && web.searchHits.length > 0) {
    const cards = web.searchHits
      .slice(0, 8)
      .map(
        (h) =>
          `<a class="web-source-card" href="${escapeHtml(h.url)}" target="_blank" rel="noopener noreferrer"><span class="web-source-title">${escapeHtml(h.title)}</span><span class="web-source-domain">${escapeHtml(displayWebUrl(h.url, 56))}</span>${h.snippet ? `<span class="web-source-snippet">${escapeHtml(truncate(h.snippet, 120))}</span>` : ""}</a>`,
      )
      .join("");
    results = `<div class="explore-step-web-sources-label">${escapeHtml(t("stream.exploreWebSourcesLabel"))}</div><div class="web-source-list">${cards}</div>`;
  } else if (web.fetchExcerpt) {
    results = `<p class="web-fetch-excerpt">${escapeHtml(web.fetchExcerpt)}</p>`;
  } else if (web.rawOutput) {
    results = `<pre class="explore-step-web-output">${escapeHtml(web.rawOutput)}</pre>`;
  }

  if (!meta && !results) return "";
  return `<div class="explore-step-web">${meta ? `<div class="explore-step-web-meta">${meta}</div>` : ""}${results}</div>`;
}

function renderExploreStepLine(line: StreamLineData, i18n: ShareI18n): string {
  const label = exploreStepLabel(line, i18n.t);
  const hits = exploreStepHits(line);
  const paths = exploreStepPaths(line);
  const webBody = isWebExploreLine(line) ? renderWebExploreBody(line, i18n) : "";
  let body = "";
  if (hits.length > 0) {
    body = `<div class="explore-step-results grep-results">${hits
      .slice(0, 12)
      .map(
        (h) =>
          `<div class="grep-hit"><span class="grep-hit-file">${escapeHtml(basename(h.path))}</span><span class="grep-hit-ln">:${h.line}</span> <span class="grep-results-snippet">${escapeHtml(truncate(h.text, 80))}</span></div>`,
      )
      .join("")}</div>`;
  } else if (paths.length > 0) {
    body = `<div class="explore-step-results">${paths
      .slice(0, 8)
      .map((p) => `<span class="explore-step-link">${escapeHtml(basename(p))}</span>`)
      .join("")}</div>`;
  } else if (webBody) {
    body = webBody;
  }

  if (isWebExploreLine(line)) {
    const open = line.kind === "tool-running" ? " open" : "";
    return `<details class="explore-step explore-step-details"${open}><summary class="explore-step-summary">${CHEV}<span class="explore-step-label">${escapeHtml(label)}</span></summary><div class="explore-step-body">${body}</div></details>`;
  }

  return `<div class="explore-step explore-step-flat"><span class="explore-step-label">${escapeHtml(label)}</span>${body}</div>`;
}

function renderExploreGroup(block: Extract<StreamBlock, { kind: "file-explore" }>, i18n: ShareI18n): string {
  const { t, tn } = i18n;
  const title = exploreGroupTitle({
    readCount: block.readCount,
    searchCount: block.searchCount,
    pathCount: block.paths.length,
    stepCount: block.lines.length,
    hasWrite: block.hasWrite,
    hasRead: block.hasRead,
    t,
    tn,
  });
  const summaryPaths = block.paths.slice(0, 2).map((p) => basename(p)).join(", ");
  const pathHint = block.paths.length > 2 ? `${summaryPaths} +${block.paths.length - 2}` : summaryPaths;
  const steps = block.lines.map((line) => renderExploreStepLine(line, i18n)).join("\n");
  return `<details class="activity-stream-explore-group activity-stream-explore-block${block.live ? " live" : ""}" open>
  <summary class="activity-stream-explore-head${block.live ? " live" : ""}">${CHEV}<span class="activity-stream-explore-title">${escapeHtml(title)}${pathHint ? `<span class="explore-summary-dot"> · </span><span class="activity-stream-explore-paths">${escapeHtml(pathHint)}</span>` : ""}</span></summary>
  <div class="activity-stream-explore-body"><div class="activity-stream-timeline">${steps}</div></div>
</details>`;
}

function renderWriteBlock(line: Extract<StreamLineData, { kind: "tool-write" }>, i18n: ShareI18n): string {
  const name = basename(line.path);
  const label = line.running ? i18n.t("stream.editing") : i18n.t("stream.editFile");
  const status = line.failed ? `<span class="fail">✕</span>` : line.running ? "" : `<span class="ok">✓</span>`;
  const preview = line.preview.trim();
  const diffBody =
    preview !== ""
      ? `<details class="file-diff-card file-change-card" open><summary class="file-diff-head">${CHEV}<span class="file-diff-at">@</span><span class="file-diff-fname">${escapeHtml(name)}</span></summary><pre class="file-diff-body-inline">${escapeHtml(preview.slice(0, 8000))}</pre></details>`
      : "";
  return `<div class="activity-stream-write-block">
  <div class="activity-stream-line activity-stream-write-label${line.failed ? " failed" : ""}">${status}<span class="activity-stream-action-title">${escapeHtml(label)}</span><span class="activity-stream-file">${escapeHtml(name)}</span></div>
  ${diffBody}
</div>`;
}

function renderTodoPanelHtml(todos: TodoEntry[], i18n: ShareI18n): string {
  if (todos.length === 0) return "";
  const done = todos.filter((todo) => todo.status === "completed" || todo.status === "cancelled").length;
  const items = todos
    .map((todo) => {
      const status =
        todo.status === "completed" || todo.status === "cancelled"
          ? "done"
          : todo.status === "in_progress"
            ? "active"
            : "pending";
      const mark = status === "done" ? "✓" : status === "active" ? "●" : "○";
      return `<li class="todo-exec-item todo-exec-${status}"><span class="todo-exec-chk">${mark}</span><span class="todo-exec-text">${escapeHtml(todo.content)}</span></li>`;
    })
    .join("");
  return `<section class="todo-panel activity-stream-todo-panel" aria-label="${escapeHtml(i18n.t("todo.aria"))}">
  <div class="todo-panel-head"><span class="todo-panel-title">${escapeHtml(i18n.t("todo.tasks", { done, total: todos.length }))}</span></div>
  <ul class="todo-exec-list">${items}</ul>
</section>`;
}

function renderStreamLine(line: StreamLineData, run: RunView, i18n: ShareI18n): string {
  if (line.kind === "todo-panel-anchor") return renderTodoPanelHtml(run.todos, i18n);
  if (line.kind === "reasoning" || line.kind === "interim") return renderThoughtLine(line, i18n);
  if (line.kind === "tool-wait" || line.kind === "tool-cmd") return renderShellCard(line, i18n);
  if (line.kind === "tool-write") return renderWriteBlock(line, i18n);
  if (line.kind === "files-changed" || line.kind === "approval") return "";

  if (line.kind === "tool-running") {
    const cat = toolCategory(line.tool.toolName);
    if (cat === "read" || cat === "search" || cat === "mcp") {
      return `<div class="activity-stream-action-line">${renderExploreStepLine(line, i18n)}</div>`;
    }
    const detail = line.path
      ? `<span class="activity-stream-file">${escapeHtml(line.detail ?? basename(line.path))}</span>`
      : line.detail
        ? `<span class="activity-stream-plain-detail">${escapeHtml(line.detail)}</span>`
        : "";
    return `<div class="activity-stream-line activity-stream-running"><span class="activity-stream-action-title">${escapeHtml(line.label)}</span>${detail}</div>`;
  }

  if (line.kind === "tool-plain") {
    const cat = toolCategory(line.tool.toolName);
    if (cat === "read" || cat === "search" || cat === "mcp") {
      return `<div class="activity-stream-action-line${line.failed ? " failed" : ""}">${renderExploreStepLine(line, i18n)}</div>`;
    }
    const detail = line.path
      ? `<span class="activity-stream-file">${escapeHtml(line.detail ?? basename(line.path))}</span>`
      : line.detail
        ? `<span class="activity-stream-plain-detail">${escapeHtml(line.detail)}</span>`
        : "";
    const icon = line.failed ? `<span class="fail">✕</span>` : line.faded ? `<span class="ok">✓</span>` : "";
    const err =
      line.failed && line.tool.output
        ? `<span class="activity-stream-error-body">${escapeHtml(truncate(redactPaths(line.tool.output), 120))}</span>`
        : "";
    return `<div class="activity-stream-line activity-stream-plain${line.faded ? " faded" : ""}${line.failed ? " failed" : ""}">${icon}<span class="activity-stream-action-title">${escapeHtml(line.label)}</span>${detail}${err}</div>`;
  }

  return "";
}

function renderActivityStream(items: RunItem[], run: RunView, i18n: ShareI18n): string {
  const finalId = lastAssistantId(run.items);
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const endedAt = run.endedAtMs ?? run.createdAtMs;
  const blocks = buildActivityStreamBlocks(items, endedAt, finalId, i18n.t, i18n.tn);
  if (blocks.length === 0) return "";
  const body = blocks
    .map((block) =>
      block.kind === "file-explore" ? renderExploreGroup(block, i18n) : renderStreamLine(block.line, run, i18n),
    )
    .filter(Boolean)
    .join("\n");
  return `<div class="activity-stream">${body}</div>`;
}

function renderRunMeta(run: RunView): string {
  const parts: string[] = [];
  if (run.mode) parts.push(`<span class="mode-pill">${escapeHtml(run.mode)}</span>`);
  if (run.modelId) parts.push(`<span class="muted">${escapeHtml(run.modelId)}</span>`);
  if (run.replay) parts.push(`<span class="muted">${escapeHtml(run.status)} · replay</span>`);
  return parts.length > 0 ? `<div class="user-msg-meta">${parts.join("")}</div>` : "";
}

function renderRunError(run: RunView): string {
  const msg = run.streamError || run.error?.message;
  if (!msg) return "";
  const code = run.error?.code ?? "stream_error";
  const modelLabel = isModelRelatedErrorCode(code) ? formatRunErrorModelLabel(run) : null;
  const modelHtml = modelLabel ? `<span class="activity-stream-error-model">${escapeHtml(modelLabel)}</span>` : "";
  return `<div class="activity-stream-line activity-stream-error" role="alert"><span class="activity-stream-error-title">${escapeHtml(code)}</span>${modelHtml}<span class="activity-stream-error-body">${escapeHtml(msg)}</span></div>`;
}

function renderRun(run: RunView, i18n: ShareI18n): string {
  const finalId = lastAssistantId(run.items);
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const showFinal = shouldShowFinalAnswer(run.items, finalId, terminal);
  const segments = buildTimelineSegments(run.items, finalId, showFinal);
  const assistantParts = segments
    .map((seg) => {
      if (seg.kind === "stream") {
        return renderActivityStream(seg.items, run, i18n);
      }
      const text = seg.item.text.trim();
      if (!text) return "";
      return `<div class="assistant-answer"><div class="markdown-body">${renderMarkdownBlock(text)}</div></div>`;
    })
    .join("\n");

  return `<article class="run run-stream">
  <div class="user-msg">
    <div class="user-msg-body">${escapeHtml(run.prompt)}</div>
    ${renderRunMeta(run)}
  </div>
  <div class="assistant">
    ${assistantParts}
    ${terminal && run.status === "failed" ? renderRunError(run) : ""}
  </div>
</article>`;
}

export interface RenderShareHtmlOptions {
  locale?: ShareLocale;
}

/** Self-contained HTML mirroring the in-app Laji chat timeline. */
export function renderShareHtmlFromConversation(
  snapshot: SessionShareSnapshot,
  conversation: ConversationState,
  opts: RenderShareHtmlOptions = {},
): string {
  const i18n = makeShareI18n(opts.locale ?? "zh-CN");
  const sharedAt = new Date(snapshot.sharedAtMs).toISOString();
  const runs = conversation.runs.map((run) => renderRun(run, i18n)).join("\n");
  const lang = i18n.locale === "zh-CN" ? "zh-CN" : "en";
  const css = loadSharePageCss();

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(snapshot.title)} · Laji</title>
  <style>${css}</style>
</head>
<body class="nd-root nd-ui-laji" data-theme="light">
  <div class="share-scroll nd-conversation-scroll">
    <div class="conversation">
      ${runs}
    </div>
    <footer class="share-foot">${escapeHtml(snapshot.workspaceName)} · ${escapeHtml(sharedAt)} · ${escapeHtml(i18n.t("share.readOnly"))}<br/>${escapeHtml(i18n.t("share.footer"))}</footer>
  </div>
</body>
</html>`;
}

/** Snapshot-only renderer (share server JSON path) — same shell CSS, simplified rows. */
export function renderShareHtmlFromSnapshot(snapshot: SessionShareSnapshot, opts: RenderShareHtmlOptions = {}): string {
  const i18n = makeShareI18n(opts.locale ?? "zh-CN");
  const sharedAt = new Date(snapshot.sharedAtMs).toISOString();
  const runs = snapshot.runs.map((run) => renderSnapshotRun(run, i18n)).join("\n");
  const lang = i18n.locale === "zh-CN" ? "zh-CN" : "en";
  const css = loadSharePageCss();

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(snapshot.title)} · Laji</title>
  <style>${css}</style>
</head>
<body class="nd-root nd-ui-laji" data-theme="light">
  <div class="share-scroll nd-conversation-scroll">
    <div class="conversation">
      ${runs}
    </div>
    <footer class="share-foot">${escapeHtml(snapshot.workspaceName)} · ${escapeHtml(sharedAt)} · ${escapeHtml(i18n.t("share.readOnly"))}<br/>${escapeHtml(i18n.t("share.footer"))}</footer>
  </div>
</body>
</html>`;
}

function renderSnapshotRun(run: SessionShareRun, i18n: ShareI18n): string {
  const meta: string[] = [];
  if (run.mode) meta.push(`<span class="mode-pill">${escapeHtml(run.mode)}</span>`);
  if (run.modelId) meta.push(`<span class="muted">${escapeHtml(run.modelId)}</span>`);
  const items = run.items
    .filter((i) => i.kind !== "user")
    .map((item) => renderSnapshotItem(item))
    .join("\n");
  return `<article class="run run-stream">
  <div class="user-msg">
    <div class="user-msg-body">${escapeHtml(run.prompt)}</div>
    ${meta.length > 0 ? `<div class="user-msg-meta">${meta.join("")}</div>` : ""}
  </div>
  <div class="assistant"><div class="activity-stream">${items}</div></div>
</article>`;
}

function renderSnapshotItem(item: SessionShareItem): string {
  switch (item.kind) {
    case "assistant":
      return `<div class="assistant-answer"><div class="markdown-body">${renderMarkdownBlock(item.text)}</div></div>`;
    case "tool":
      return `<div class="activity-stream-line activity-stream-plain"><span class="activity-stream-action-title">${escapeHtml(item.toolName)}</span><span class="activity-stream-plain-detail">${escapeHtml(item.state)}</span>${item.summary ? `<span class="activity-stream-error-body">${escapeHtml(truncate(item.summary, 160))}</span>` : ""}</div>`;
    case "error":
      return `<div class="activity-stream-line activity-stream-error"><span class="activity-stream-error-title">${escapeHtml(item.code)}</span><span class="activity-stream-error-body">${escapeHtml(item.message)}</span></div>`;
    case "note":
      return `<details class="activity-stream-reasoning" open><summary><span>${escapeHtml("Note")}</span>${CHEV}</summary><div class="activity-stream-thought-flat">${escapeHtml(item.text)}</div></details>`;
    default:
      return "";
  }
}
