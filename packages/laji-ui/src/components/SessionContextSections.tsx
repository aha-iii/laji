import { useState, type ReactNode } from "react";

import type { RunStatus } from "@laji/client-core/shared/events";

import { useT } from "../i18n";
import { artifactMediaOf } from "../run-artifacts";
import type { SessionBackgroundTask, SessionResource, SessionSubagent } from "../session-context-model";
import { Icon } from "./Icon";

/** 一屏先给三条：再多就该让「查看更多」出手，别把产物清单挤出可视区。 */
const PREVIEW_LIMIT = 3;

interface Props {
  resources: readonly SessionResource[];
  subagents: readonly SessionSubagent[];
  background: readonly SessionBackgroundTask[];
  /** 图片资源画缩略图用：和媒体产物同一条寻址（工作区相对路径 → 可加载 URL）。 */
  mediaSrc?(rel: string): string;
  onOpenFile?(path: string): void;
  /** 图片资源点一下先预览，不把人直接带进编辑器 —— 跟媒体产物卡一致。 */
  onPreviewResource?(resource: SessionResource): void;
  onOpenSubagent?(childRunId: string): void;
  onLocateRun?(runId: string): void;
}

function statusLabel(status: RunStatus, t: ReturnType<typeof useT>): string {
  const known: RunStatus[] = ["created", "executing", "awaiting", "completed", "failed", "cancelled", "unknown"];
  return known.includes(status) ? t(`status.${status}`) : status;
}

function subagentKindLabel(kind: string, t: ReturnType<typeof useT>): string {
  if (kind === "explore") return t("subagent.kind.explore");
  if (kind === "general") return t("subagent.kind.general");
  return kind;
}

function ContextGroup({
  title,
  count,
  rows,
}: {
  title: string;
  count: number;
  rows: ReactNode[];
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const overflow = rows.length > PREVIEW_LIMIT;
  const visible = expanded || !overflow ? rows : rows.slice(0, PREVIEW_LIMIT);
  // 空块不占位：标题 + 「0」 + 一句空话只是噪声，读者要看的是下面真正有的东西。
  if (rows.length === 0) return null;
  return (
    <section className="nd-nc-group nd-nc-ctx-group">
      <h4 className="nd-nc-group-label">
        {title}
        <span>{count}</span>
        {overflow ? (
          <button
            type="button"
            className="nd-nc-ctx-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? t("artifacts.ctx.collapse") : t("artifacts.ctx.more")}
          </button>
        ) : null}
      </h4>
      {visible}
    </section>
  );
}

/** 产物清单下面那三块：用户带进来的资源、委派出去的子智能体、还在后台跑的任务。 */
export function SessionContextSections({
  resources,
  subagents,
  background,
  mediaSrc,
  onOpenFile,
  onPreviewResource,
  onOpenSubagent,
  onLocateRun,
}: Props) {
  const t = useT();

  // 三块都空时不占地方：新会话的面板还是只回答「这一轮交了什么」。
  if (resources.length === 0 && subagents.length === 0 && background.length === 0) return null;

  const resourceRows = resources.map((resource) => {
    // 截图/粘贴进来的图占绝大多数：一行文件名认不出是哪张，直接把缩略图放出来。
    const src = artifactMediaOf(resource.path) === "image" ? mediaSrc?.(resource.path) : undefined;
    const open = (): void => {
      if (src && onPreviewResource) onPreviewResource(resource);
      else onOpenFile?.(resource.path);
    };
    return (
      <div
        key={`r:${resource.path}`}
        className={`nd-nc-ctx-row${src ? " has-thumb" : ""}`}
        role="button"
        tabIndex={0}
        title={resource.path}
        onClick={open}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          open();
        }}
      >
        {src ? (
          <img className="nd-nc-ctx-thumb" src={src} alt="" loading="lazy" />
        ) : (
          <Icon name="file" size={13} className="nd-nc-ctx-lead" />
        )}
        <span className="nd-nc-ctx-title">{resource.name}</span>
        {resource.dir ? <span className="nd-nc-ctx-meta">{resource.dir}</span> : null}
      </div>
    );
  });

  const subagentRows = subagents.map((row) => {
    const meta = `${subagentKindLabel(row.kind, t)} · ${statusLabel(row.status, t)}`;
    const open = () => {
      if (row.childRunId) onOpenSubagent?.(row.childRunId);
      else onLocateRun?.(row.parentRunId);
    };
    return (
      <div
        key={`s:${row.key}`}
        className={`nd-nc-ctx-row${row.live ? " is-live" : ""}`}
        role="button"
        tabIndex={0}
        title={`${meta} · ${t("artifacts.ctx.locate")}`}
        onClick={open}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          open();
        }}
      >
        <Icon name="subagents" size={13} className="nd-nc-ctx-lead" />
        <span className="nd-nc-ctx-title">{row.title || t("subagent.wait.targetFallback")}</span>
        <span className="nd-nc-ctx-meta">{meta}</span>
      </div>
    );
  });

  const backgroundRows = background.map((row) => (
    <div
      key={row.key}
      className={`nd-nc-ctx-row${row.live ? " is-live" : ""}`}
      role={onLocateRun ? "button" : undefined}
      tabIndex={onLocateRun ? 0 : undefined}
      title={`${row.detail || row.title} · ${t("artifacts.ctx.locate")}`}
      onClick={onLocateRun ? () => onLocateRun(row.runId) : undefined}
      onKeyDown={
        onLocateRun
          ? (e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              onLocateRun(row.runId);
            }
          : undefined
      }
    >
      <Icon name={row.kind === "shell" ? "terminal" : "subagents"} size={13} className="nd-nc-ctx-lead" />
      <span className="nd-nc-ctx-title">{row.title}</span>
      <span className="nd-nc-ctx-meta">
        {row.live ? t("artifacts.ctx.running") : t("artifacts.ctx.idle")}
      </span>
    </div>
  ));

  return (
    <>
      <ContextGroup title={t("artifacts.resources.title")} count={resources.length} rows={resourceRows} />
      <ContextGroup title={t("artifacts.subagents.title")} count={subagents.length} rows={subagentRows} />
      <ContextGroup title={t("artifacts.background.title")} count={background.length} rows={backgroundRows} />
    </>
  );
}
