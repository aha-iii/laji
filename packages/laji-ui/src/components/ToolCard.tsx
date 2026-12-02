import { useEffect, useState } from "react";

import { summarizeArgs, toolDisplayLabel, toolCategory, toolTargetPath } from "@laji/client-core/shared/args";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ToolItem } from "@laji/client-core/shared/model";
import { formatBytes, formatDuration } from "../format";
import { extractDiffPreview } from "../run-activity";
import { useT } from "../i18n";
import { ApprovalCard } from "./ApprovalCard";
import { Icon } from "./Icon";
import { WriteDiffInline } from "./WriteDiffInline";

interface Props {
  item: ToolItem;
  runId: string;
  /** When the run finished, read/write/search steps stay expanded by default. */
  runTerminal?: boolean;
  /** Inline step inside a work-phase block; no card chrome, collapsed by default. */
  compact?: boolean;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string): void;
}

const ICONS = { shell: "terminal", write: "pencil", read: "file", search: "search", mcp: "plug", other: "plug" } as const;

export function ToolCard({ item, runId, runTerminal = false, compact = false, onApprove, onOpenDiff, onOpenFile }: Props) {
  const t = useT();
  const category = toolCategory(item.toolName);
  const summary = summarizeArgs(item.toolName, item.argumentsJson);
  const target = toolTargetPath(item.toolName, item.argumentsJson);
  const awaiting = item.state === "awaiting";
  const diffPreview = extractDiffPreview(item.approval?.preview, item.output);
  const showInlineDiff = category === "write" && diffPreview !== "" && !item.approval;
  const expandByDefault = compact
    ? item.state === "failed" || awaiting || showInlineDiff
    : item.state === "failed" || awaiting || (runTerminal && (category === "read" || category === "write" || category === "search" || category === "shell"));
  const [open, setOpen] = useState(expandByDefault);
  useEffect(() => {
    if (expandByDefault) setOpen(true);
  }, [expandByDefault]);

  return (
    <div className={`tool tool-${item.state} tool-cat-${category}${compact ? " tool-compact" : ""}`}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <Icon name={ICONS[category]} size={13} className="tool-icon" />
        <span className="tool-name" title={item.toolName}>{toolDisplayLabel(item.toolName, t)}</span>
        <span className="tool-summary" title={summary}>
          {summary}
        </span>
        <span className="tool-state">
          {item.state === "running" && <span className="spinner" aria-label={t("tool.running")} />}
          {awaiting && <span className="badge badge-warn">{t("tool.approval")}</span>}
          {item.state === "ok" && item.durationMs === 0 && item.outputBytes > 0 && (
            <span className="badge tool-session-cache" title={t("tool.sessionCache.title")}>
              {t("tool.sessionCache")}
            </span>
          )}
          {item.state === "ok" && <Icon name="check" size={12} className="ok" />}
          {item.state === "failed" && <Icon name="x" size={12} className="fail" />}
          {(item.state === "ok" || item.state === "failed") && item.durationMs > 0 && (
            <span className="muted">{formatDuration(item.durationMs)}</span>
          )}
        </span>
      </button>
      {open && (
        <div className="tool-body">
          {item.approval && (
            <ApprovalCard runId={runId} approval={item.approval} onApprove={onApprove} onOpenDiff={onOpenDiff} embedded />
          )}
          {!item.approval && category === "shell" && (
            <pre className="shell-cmd">
              <span className="prompt-sign">$</span> {summary}
            </pre>
          )}
          {target && (
            <div className="tool-target">
              <button className="file-chip" onClick={() => onOpenFile(target)} title={t("tool.open", { path: target })}>
                <Icon name="file" size={11} /> {target}
              </button>
            </div>
          )}
          {showInlineDiff && (
            <WriteDiffInline
              toolName={item.toolName}
              argumentsJson={item.argumentsJson}
              preview={diffPreview}
              callId={item.callId}
              onOpenDiff={onOpenDiff}
              onOpenFile={onOpenFile}
            />
          )}
          {(item.state === "ok" || item.state === "failed") && (
            <details className="tool-output" open={item.state === "failed"}>
              <summary>
                {t(item.state === "failed" ? "tool.output.error" : "tool.output")}
                <span className="muted"> · {formatBytes(item.outputBytes || item.output.length)}</span>
              </summary>
              <pre>{item.output === "" ? t("tool.output.empty") : item.output}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
