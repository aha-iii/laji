import { useState } from "react";

import type { RunItem, ToolItem } from "@laji/client-core/shared/model";

import { buildWaitSubagentHarnessModel } from "../harness-stream-kind";
import { useT, type MessageKey } from "../i18n";
import type { WaitSubagentOutcome } from "../wait-subagent-display";
import { waitSubagentView } from "../wait-subagent-display";
import { Icon } from "./Icon";
import { HarnessStreamRow } from "./HarnessStreamRow";

interface Props {
  tool: ToolItem;
  live: boolean;
  failed: boolean;
  items?: readonly RunItem[];
  onOpen?: (runId: string) => void;
}

const META_KEY: Record<Exclude<WaitSubagentOutcome, "running">, MessageKey> = {
  completed: "subagent.wait.meta.done",
  timeout: "subagent.wait.meta.timeout",
  failed: "subagent.wait.meta.failed",
  cancelled: "subagent.wait.meta.cancelled",
};

/** wait_subagent: 等待 · Subagent · <可点目标名> · 已完成. */
export function WaitSubagentHarnessRow({ tool, live, failed, items = [], onOpen }: Props) {
  const t = useT();
  const view = waitSubagentView(tool, items, t("subagent.wait.targetFallback"));
  const outcome = live ? "running" : view.outcome;
  const canOpen = Boolean(view.childRunId && onOpen);
  const [open, setOpen] = useState(failed || outcome === "failed");

  const meta = outcome === "running" ? undefined : t(META_KEY[outcome]);
  const model = buildWaitSubagentHarnessModel({
    tagLabel: t("subagent.wait.tag"),
    kindLabel: t("subagent.wait.kind"),
    name: view.targetName,
    meta,
    live,
  });

  const resultToken =
    outcome === "running"
      ? t("subagent.wait.body.pending")
      : outcome === "timeout"
        ? "Timeout"
        : outcome === "cancelled"
          ? "Cancelled"
          : outcome === "failed"
            ? "Failed"
            : "Completed";

  return (
    <details
      className={`activity-stream-reasoning activity-stream-wait${live ? " live" : ""}${failed || outcome === "failed" ? " failed" : ""}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <HarnessStreamRow
          model={model}
          failed={failed || outcome === "failed"}
          shimmerName={false}
          onNameClick={
            canOpen
              ? () => {
                  onOpen!(view.childRunId!);
                }
              : undefined
          }
        />
        <Icon name="chevron" size={12} className="chev stream-row-lead" />
      </summary>
      <div className={`activity-stream-wait-body${failed || outcome === "failed" ? " is-fail" : ""}`}>
        {outcome === "running" ? (
          <p>{t("subagent.wait.body.pending")}</p>
        ) : (
          <>
            <p>
              <span className="wait-k">{t("subagent.wait.body.result")}</span>
              {" · "}
              <span className="wait-v">{resultToken}</span>
            </p>
            {view.summary ? (
              <p>
                <span className="wait-k">{t("subagent.wait.body.summary")}</span>
                {" · "}
                <span className="wait-v">{view.summary}</span>
              </p>
            ) : null}
          </>
        )}
      </div>
    </details>
  );
}
