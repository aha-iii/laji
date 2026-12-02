import { useEffect, useState } from "react";

import { useT } from "../i18n";
import { Icon } from "./Icon";

/** 剩余秒数 → `mm:ss`（与状态位的档位判定同口径）。 */
export function countdownText(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** > 10 分钟不争注意 / 10 分钟内升一档 / 1 分钟内转 error。 */
export function countdownPhase(secs: number): "far" | "near" | "crit" | "expired" {
  if (secs <= 0) return "expired";
  if (secs <= 60) return "crit";
  if (secs <= 600) return "near";
  return "far";
}

/**
 * 待审批摘要行右端的槽：状态 + 剩余时间角标（与原型 F2 一致 —— 两者同栏、靠行尾）。
 *
 * 状态从行内 meta 搬到这里，是因为它和角标讲的是同一件事（这单还在等、还剩多久）；
 * 分开放会让眼睛在行内来回找。
 */
export function ApprovalTail({ timeoutSecs }: { timeoutSecs?: number }) {
  const t = useT();
  return (
    <span className="approval-tail">
      <span className="harness-stream-meta harness-stream-meta--pending">
        {t("status.awaiting")}
      </span>
      <ApprovalCountdown timeoutSecs={timeoutSecs} />
    </span>
  );
}

interface Props {
  /**
   * 事件到达时的剩余秒数（`ApprovalInfo.timeoutSecs`，进审批那一刻的快照）；0 / 缺省 = 未知。
   *
   * 只有这一个快照、之后 daemon 不再推秒，所以每秒由前端自己数；到点写 `00:00`，
   * 真正的拒绝收尾仍等 daemon 事件（`approval_flow.rs` 的 deadline 分支）。
   */
  timeoutSecs?: number;
}

/**
 * 待审批摘要行右端的剩余时间角标：`mm:ss`，靠 `margin-left: auto` 贴到行尾。
 *
 * 定时器只在「有剩余秒数」时启动（同屏待审批卡通常 0~2 张），到点即停。
 */
export function ApprovalCountdown({ timeoutSecs }: Props) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  const [basis, setBasis] = useState(() => ({ secs: timeoutSecs, at: Date.now() }));
  const active = timeoutSecs !== undefined && timeoutSecs > 0;

  useEffect(() => {
    setBasis({ secs: timeoutSecs, at: Date.now() });
  }, [timeoutSecs]);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  if (!active || basis.secs === undefined) return null;
  const remain = Math.max(0, Math.round(basis.secs - (now - basis.at) / 1000));
  const phase = countdownPhase(remain);

  return (
    <span
      className={`approval-countdown approval-countdown--${phase}`}
      role="timer"
      aria-label={t("approval.countdown.aria")}
      title={t("approval.countdown.title")}
    >
      <Icon name="clock" size={11} />
      <span className="approval-countdown-num">{countdownText(remain)}</span>
    </span>
  );
}
