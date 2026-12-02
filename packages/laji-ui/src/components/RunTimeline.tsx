import { useMemo } from "react";

import { toolCategory } from "@laji/client-core/shared/args";
import type { RunView } from "@laji/client-core/shared/model";
import type { MessageKey } from "../i18n";
import { buildCompactTimelineSteps, buildTimelineSteps, type TimelineStep } from "../run-activity";
import { formatTokens } from "../format";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

const ICONS = {
  reasoning: "event",
  tool: "plug",
  plan: "history",
  assistant: "send",
  error: "warning",
  filesChanged: "pencil",
  contextCompacted: "event",
} as const;

interface Props {
  run: RunView;
  terminal: boolean;
  /** Compact strip inside the conversation; full list in the desktop side panel. */
  compact?: boolean;
  selectedStepId?: string | null;
  onOpenFile(path: string): void;
  onSelectStep?(stepId: string): void;
}

export function RunTimeline({ run, terminal, compact = false, selectedStepId, onOpenFile, onSelectStep }: Props) {
  const { t, tn } = useI18n();
  const steps = useMemo(() => (compact ? buildCompactTimelineSteps(run, t) : buildTimelineSteps(run, t)), [run, compact, t]);
  const visible = compact ? steps.slice(-12) : steps;

  if (visible.length === 0) return null;

  return (
    <div className={`run-timeline ${compact ? "run-timeline-compact" : ""}`} aria-label={t("timeline.aria")}>
      {compact && visible.length > 0 && (
        <div className="run-timeline-compact-label muted">{t("timeline.compactLabel")}</div>
      )}
      {!compact && (
        <div className="run-timeline-title">
          <Icon name="history" size={12} />
          {t("timeline.title")}
          {!terminal && (
            <span className="run-timeline-live">
              <span className="spinner" aria-hidden />
            </span>
          )}
        </div>
      )}
      <ol className="run-timeline-list">
        {visible.map((step, idx) => (
          <TimelineRow
            key={step.id}
            step={step}
            last={idx === visible.length - 1 && !terminal}
            selected={selectedStepId === step.id}
            onOpenFile={onOpenFile}
            onSelect={onSelectStep}
            tn={tn}
            t={t}
          />
        ))}
      </ol>
    </div>
  );
}

function TimelineRow({
  step,
  last,
  selected,
  onOpenFile,
  onSelect,
  tn,
  t,
}: {
  step: TimelineStep;
  last: boolean;
  selected: boolean;
  onOpenFile(path: string): void;
  onSelect?(stepId: string): void;
  tn: (key: string, n: number) => string;
  t: (key: MessageKey) => string;
}) {
  const icon = step.kind === "tool" ? toolIcon(step) : ICONS[step.kind];
  const label = stepLabel(step, t, tn);
  const detail =
    step.kind === "contextCompacted" && step.beforeTokens !== undefined && step.afterTokens !== undefined
      ? `${formatTokens(step.beforeTokens)}→${formatTokens(step.afterTokens)}`
      : step.detail;
  const running = step.state === "running" || (last && step.kind === "reasoning");
  const clickable = step.path !== undefined || onSelect !== undefined;
  const rowTitle =
    step.kind === "contextCompacted" && step.beforeTokens !== undefined
      ? t(
          step.summarizedByModel ? "compact.method.model" : "compact.method.truncate",
        ) + ` · ${formatTokens(step.beforeTokens)} → ${formatTokens(step.afterTokens ?? 0)}`
      : (step.toolName ?? detail ?? undefined);

  return (
    <li className={`run-timeline-item run-timeline-${step.kind} ${selected ? "selected" : ""} state-${step.state ?? "ok"}`}>
      <span className="run-timeline-rail" aria-hidden />
      <button
        type="button"
        className="run-timeline-row"
        disabled={!clickable}
        title={rowTitle}
        onClick={() => {
          if (step.path) onOpenFile(step.path);
          else onSelect?.(step.id);
        }}
      >
        <Icon name={icon} size={12} className="run-timeline-icon" />
        <span className="run-timeline-label">{label}</span>
        {detail && (
          <span
            className={`run-timeline-detail${step.kind === "reasoning" ? " run-timeline-reasoning-preview" : ""}`}
            title={detail}
          >
            {step.kind === "reasoning" ? detail : basename(detail)}
          </span>
        )}
        {running && <span className="spinner run-timeline-spinner" aria-label={t("tool.running")} />}
        {step.state === "failed" && <Icon name="x" size={11} className="fail" />}
        {step.state === "awaiting" && <span className="badge badge-warn">{t("tool.approval")}</span>}
        {step.state === "ok" && step.kind === "tool" && !running && <Icon name="check" size={11} className="ok" />}
      </button>
    </li>
  );
}

function toolIcon(step: TimelineStep): "file" | "pencil" | "search" | "terminal" | "plug" {
  if (!step.toolName) return "plug";
  const cat = toolCategory(step.toolName);
  if (cat === "read") return "file";
  if (cat === "write") return "pencil";
  if (cat === "search") return "search";
  if (cat === "shell") return "terminal";
  return "plug";
}

function stepLabel(step: TimelineStep, t: (key: MessageKey) => string, tn: (key: string, n: number) => string): string {
  switch (step.kind) {
    case "reasoning":
      return tn("timeline.reasoning", Number(step.detail) || 0);
    case "plan":
      return t("timeline.plan");
    case "assistant":
      return step.assistantPhase === "final" ? t("timeline.answer") : t("timeline.note");
    case "error":
      return step.label;
    case "filesChanged":
      return tn("timeline.filesChanged", Number(step.detail) || 0);
    case "contextCompacted":
      return t("timeline.contextCompacted");
    case "tool":
      return step.label;
    default:
      return step.label;
  }
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
