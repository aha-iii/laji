import { useState } from "react";

import type { RunItem, ToolItem } from "@laji/client-core/shared/model";

import type { HarnessStreamModel } from "../harness-stream-kind";
import { useI18n } from "../i18n";
import {
  parseSubagentControlMessage,
  parseSubagentListOutput,
  SUBAGENT_CONTROL_ICON,
  subagentControlAction,
  subagentControlVerbKey,
} from "../subagent-control-display";
import { resolveWaitSubagentTarget } from "../wait-subagent-display";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";

interface Props {
  tool: ToolItem;
  live: boolean;
  failed: boolean;
  items?: readonly RunItem[];
  onOpen?: (runId: string) => void;
}

/**
 * list / cancel / suspend / resume / send_subagent — Subagent · 动作 · 目标。
 * 有正文（list 清单 / send 消息）才折叠（默认展开）；cancel 等单行不可折叠。
 */
export function SubagentControlHarnessRow({ tool, live, failed, items = [], onOpen }: Props) {
  const { t, tn } = useI18n();
  const [open, setOpen] = useState(true);
  const action = subagentControlAction(tool.toolName);
  const { childRunId, targetName } = resolveWaitSubagentTarget(
    tool,
    items,
    t("subagent.wait.targetFallback"),
  );
  const entries = action === "list" ? parseSubagentListOutput(tool.output) : [];
  const message = action === "send" ? parseSubagentControlMessage(tool.argumentsJson) : "";
  // 失败时后端错误原文（`ToolInvocationResult.output`）必须露出来，否则只有「失败」两个字。
  const errorText = failed ? tool.output.trim() : "";
  const canOpen = Boolean(childRunId && onOpen);
  const hasBody = entries.length > 0 || Boolean(message) || Boolean(errorText);

  const model: HarnessStreamModel = {
    cat: "subagents",
    tagLabel: t("subagent.control.tag"),
    icon: action ? SUBAGENT_CONTROL_ICON[action] : undefined,
    verb: action ? t(subagentControlVerbKey(action, live, failed)) : "",
    name: action === "list" ? t("subagent.wait.targetFallback") : targetName,
    // 失败态由动词承担（发送失败），不再追加 meta「失败」。
    meta: failed
      ? undefined
      : action === "list" && !live
        ? tn("subagent.control.meta.count", entries.length)
        : undefined,
    live,
    executing: live,
  };

  const row = (
    <>
      {hasBody ? null : <span className="stream-row-lead mode-harness-lead" aria-hidden />}
      <HarnessStreamRow
        model={model}
        failed={failed}
        shimmerName={false}
        onNameClick={canOpen ? () => onOpen!(childRunId!) : undefined}
      />
      {hasBody ? <Icon name="chevron" size={12} className="chev stream-row-lead" /> : null}
    </>
  );

  const body = (
    <div className="subagent-control-body">
      {entries.length > 0 ? (
        <ul className="subagent-control-list">
          {entries.map((entry) => (
            <li className="subagent-control-list-item" key={entry.childRunId}>
              {onOpen ? (
                <button
                  type="button"
                  className="subagent-control-list-name"
                  onClick={() => onOpen(entry.childRunId)}
                >
                  {entry.name}
                </button>
              ) : (
                <span className="subagent-control-list-name is-static">{entry.name}</span>
              )}
              <span
                className={`subagent-control-status${entry.statusMod ? ` subagent-control-status--${entry.statusMod}` : ""}`}
                title={t(entry.statusKey)}
              >
                {entry.statusIcon ? (
                  <Icon name={entry.statusIcon} size={14} />
                ) : (
                  <span className="spinner" aria-hidden />
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {message ? <p className="subagent-control-msg">{message}</p> : null}
      {errorText ? <p className="subagent-control-msg is-error">{errorText}</p> : null}
    </div>
  );

  if (!hasBody) {
    return (
      <div className="activity-stream-control-single">
        <div className="activity-stream-action-line activity-stream-action-line--harness">{row}</div>
      </div>
    );
  }

  return (
    <details
      className={`activity-stream-control-fold${failed ? " failed" : ""}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{row}</summary>
      {body}
    </details>
  );
}
