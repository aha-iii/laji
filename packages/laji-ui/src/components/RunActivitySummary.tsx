// Cursor-style activity strip: thinking, files read, files edited.

import type { ReactNode } from "react";

import { deriveLiveRunAction, summarizeRunActivity } from "../run-activity";
import type { RunView } from "@laji/client-core/shared/model";
import { timelineToolLabel, toolCategory } from "@laji/client-core/shared/args";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

const MAX_PATH_CHIPS = 4;

interface Props {
  run: RunView;
  terminal: boolean;
  onOpenFile(path: string): void;
  /** Laji stream layout: compact strip above the activity feed. */
  stream?: boolean;
}

export function RunActivitySummary({ run, terminal, onOpenFile, stream = false }: Props) {
  const { t, tn } = useI18n();
  const stats = summarizeRunActivity(run);
  const live = deriveLiveRunAction(run, t);
  const busy = !terminal && run.items.length === 0 && run.status !== "failed" && run.status !== "cancelled";

  if (busy) {
    return (
      <div className={`run-activity run-activity-busy${stream ? " run-activity-stream" : ""}`} aria-live="polite">
        <span className="run-activity-chip run-activity-live">
          <span className="spinner" aria-hidden />
          {t("activity.working")}
        </span>
      </div>
    );
  }

  const chips: ReactNode[] = [];

  if (live) {
    chips.push(
      <span key="live" className="run-activity-chip run-activity-live run-activity-now">
        <span className="spinner" aria-hidden />
        {live.detail ? `${t(live.labelKey)} · ${live.detail}` : t(live.labelKey)}
      </span>,
    );
  }

  if (stats.reasoningWords > 0 && !stream) {
    chips.push(
      <span key="think" className="run-activity-chip">
        <Icon name="event" size={11} />
        {tn("activity.reasoning", stats.reasoningWords)}
      </span>,
    );
  }

  for (const path of stats.readPaths.slice(0, MAX_PATH_CHIPS)) {
    chips.push(
      <button key={`r-${path}`} type="button" className="run-activity-chip run-activity-file" title={path} onClick={() => onOpenFile(path)}>
        <Icon name="file" size={11} />
        {basename(path)}
      </button>,
    );
  }
  if (stats.readPaths.length > MAX_PATH_CHIPS) {
    chips.push(
      <span key="r-more" className="run-activity-chip muted">
        {tn("activity.readMore", stats.readPaths.length - MAX_PATH_CHIPS)}
      </span>,
    );
  }

  if (stats.searchCount > 0) {
    chips.push(
      <span key="search" className="run-activity-chip">
        <Icon name="search" size={11} />
        {tn("activity.search", stats.searchCount)}
      </span>,
    );
  }

  if (stats.shellCount > 0) {
    chips.push(
      <span key="shell" className="run-activity-chip">
        <Icon name="terminal" size={11} />
        {tn("activity.shell", stats.shellCount)}
      </span>,
    );
  }

  if (stats.filesChangedCount > 0) {
    chips.push(
      <span key="changed" className="run-activity-chip run-activity-edit">
        <Icon name="pencil" size={11} />
        {tn("activity.filesChanged", stats.filesChangedCount)}
        {(stats.addedLines > 0 || stats.removedLines > 0) && (
          <>
            <span className="diff-add">+{stats.addedLines}</span>
            <span className="diff-del">−{stats.removedLines}</span>
          </>
        )}
      </span>,
    );
  } else if (stats.writePaths.length > 0 && !stream) {
    for (const path of stats.writePaths.slice(0, MAX_PATH_CHIPS)) {
      chips.push(
        <button key={`w-${path}`} type="button" className="run-activity-chip run-activity-edit run-activity-file" title={path} onClick={() => onOpenFile(path)}>
          <Icon name="pencil" size={11} />
          {basename(path)}
        </button>,
      );
    }
  }

  if (stats.mcpCount > 0) {
    const mcpTools: { key: string; label: string; full: string }[] = [];
    for (const item of run.items) {
      if (item.kind !== "tool" || toolCategory(item.toolName) !== "mcp") continue;
      mcpTools.push({ key: item.id, label: timelineToolLabel(item.toolName), full: item.toolName });
    }
    for (const tool of mcpTools.slice(0, MAX_PATH_CHIPS)) {
      chips.push(
        <span key={`mcp-${tool.key}`} className="run-activity-chip" title={tool.full}>
          <Icon name="plug" size={11} />
          {tool.label}
        </span>,
      );
    }
    if (mcpTools.length > MAX_PATH_CHIPS) {
      chips.push(
        <span key="mcp-more" className="run-activity-chip muted">
          {tn("activity.mcpMore", mcpTools.length - MAX_PATH_CHIPS)}
        </span>,
      );
    }
  }

  if (stats.toolFailed > 0) {
    chips.push(
      <span key="fail" className="run-activity-chip run-activity-fail">
        <Icon name="warning" size={11} />
        {tn("activity.toolFailed", stats.toolFailed)}
      </span>,
    );
  }

  if (stats.directAnswer && terminal) {
    chips.push(
      <span key="direct" className="run-activity-chip muted">
        {t("activity.directAnswer")}
      </span>,
    );
  }

  if (chips.length === 0) return null;

  return <div className={`run-activity${stream ? " run-activity-stream" : ""}`}>{chips}</div>;
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
