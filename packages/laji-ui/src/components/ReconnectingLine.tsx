import { useT } from "../i18n";

export interface ReconnectingLineProps {
  /**
   * 1-based attempt of this run's own stream resume. Absent → just「正在重连…」.
   *
   * 单次断流期间只占一行、就地改次数：每尝试一次就追加一行，会读成三个不同的任务。
   */
  attempt?: number | null;
  /** The attempt window (`MAX_STREAM_RESUME_ATTEMPTS`); 0/absent → show the number alone. */
  max?: number | null;
  /**
   * 主机正在拉起引擎（`connection.status === "starting"`），而不是在跑流续传重试。
   *
   * 断流后 `recoverConnection` 会先做几次快重试，失败再 spawn 引擎并等它 bind ——
   * 后者在 dev 镜像里可能持续几分钟，此期间次数不再前进。继续显示「第 1/3 次」
   * 会让用户以为卡死，所以要单独说明是引擎在启动。
   */
  engineStarting?: boolean;
}

/** Inline reconnect status below the user message, like Cursor Composer. */
export function ReconnectingLine({
  attempt = null,
  max = null,
  engineStarting = false,
}: ReconnectingLineProps = {}) {
  const t = useT();
  const n = attempt != null && attempt > 0 ? attempt : null;
  const text = engineStarting
    ? t("conn.engineStarting")
    : n === null
      ? t("conn.reconnectingShort")
      : max != null && max > 0
        ? t("conn.reconnectingAttemptOf", { attempt: String(n), max: String(max) })
        : t("conn.reconnectingAttempt", { attempt: String(n) });
  return (
    <div
      className="reconnecting-line"
      role="status"
      aria-live="polite"
      data-stream-retry={engineStarting ? undefined : (n ?? undefined)}
      data-stream-engine-start={engineStarting ? "" : undefined}
    >
      {text}
    </div>
  );
}
