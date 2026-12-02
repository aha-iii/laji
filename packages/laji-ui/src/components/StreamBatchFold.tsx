import { useState } from "react";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";
import { HARNESS_STREAM_ICON } from "../harness-stream-kind";
import type { BatchFoldSummary } from "../stream-batch-title";

interface Props {
  summary: BatchFoldSummary;
  children: React.ReactNode;
}

/**
 * 批折叠条：左侧类别图标 + 标题 + 行尾 chevron，无边框无底纹，hover 只提亮文字。
 *
 * 标题来源：模型自己写的 `intent`（跟随正在运行的调用）；还没写出来时挂占位头：不带类别前缀，
 * 只显示「继续处理任务」，图标统一换成任务图标（执行中的批次不细分类别）。
 */
export function StreamBatchFold({ summary, children }: Props) {
  const [open, setOpen] = useState(false);
  const { t } = useI18n();
  const untitled = summary.summary === "";
  const icon = untitled ? "listChecks" : HARNESS_STREAM_ICON[summary.cat];
  const title = untitled ? t("stream.batchUntitled") : summary.summary;

  return (
    <details
      className={`activity-stream-reasoning activity-stream-batch${summary.live ? " live" : ""}${
        untitled ? " untitled" : ""
      }`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="activity-stream-batch-head activity-stream-reasoning-summary">
        <Icon name={icon} size={13} className="activity-stream-batch-icon" />
        <span className="activity-stream-batch-title">{title}</span>
        <Icon name="chevron" size={12} className="activity-stream-batch-chev" />
      </summary>
      <div className="activity-stream-batch-body">{children}</div>
    </details>
  );
}
