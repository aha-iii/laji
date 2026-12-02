import { createContext, useContext } from "react";
import { useT } from "../i18n";
import type { RunErrorView } from "../run-error-format";

/** 时间线能给错误行提供的动作。props 优先，缺失时回落到这里 —— 免得把回调层层透传进 StreamLineBody。 */
export const StreamErrorActionsContext = createContext<{
  onOpenSettings?: () => void;
  onReconnect?: () => void;
}>({});

interface Props {
  view: RunErrorView;
  rawCode: string;
  /** Resolved model label when the failure is model/provider related. */
  modelLabel?: string | null;
  onOpenSettings?(): void;
  onReconnect?(): void;
  /** 记录级：留在时间线上但不抢视线（不是「这次运行失败了」）。 */
  muted?: boolean;
}

export function RunErrorCard({ view, modelLabel, muted, onOpenSettings, onReconnect }: Props) {
  const t = useT();
  const ctx = useContext(StreamErrorActionsContext);
  const openSettings = onOpenSettings ?? ctx.onOpenSettings;
  const reconnect = onReconnect ?? ctx.onReconnect;
  const action =
    view.action === "settings" && openSettings
      ? { label: t("run.error.action.settings"), onClick: openSettings }
      : view.action === "reconnect" && reconnect
        ? { label: t("run.error.action.reconnect"), onClick: reconnect }
        : null;

  return (
    <div
      className={`activity-stream-line activity-stream-error${muted ? " activity-stream-error--muted" : ""}`}
      role={muted ? "note" : "alert"}
      aria-label={t("run.error.aria")}
    >
      <span className="activity-stream-error-title">{t(view.titleKey)}</span>
      {modelLabel ? <span className="activity-stream-error-model">{t("run.error.model", { model: modelLabel })}</span> : null}
      {view.bodyKey ? <span className="activity-stream-error-body">{t(view.bodyKey)}</span> : null}
      {view.detail ? (
        <span className="activity-stream-error-body" title={view.detail}>
          {view.detail}
        </span>
      ) : null}
      {action ? (
        <button type="button" className="activity-stream-error-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}
