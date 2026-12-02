/**
 * 右下角审批通知窗的线协议（主进程 ↔ 独立 BrowserWindow）。
 *
 * 为什么单独一个窗口：Electron 的 `Notification.actions` 只在 macOS 生效，Windows 原生
 * toast 加不了动态按钮，而这里要的正是「像审批卡一样：写清是什么事 + 三个按钮直接决策」。
 */

/** 与 `ApprovalInfo` 同形的子集：只带渲染一张通知卡需要的字段。 */
export interface ApprovalToastRequest {
  runId: string;
  callId: string;
  toolName: string;
  argumentsJson: string;
  reason: string;
  /** `security:{gate}` / `security:mcp_grant` / `policy:approval`；空 = 未知。 */
  source?: string;
  risk?: "low" | "medium" | "high" | "critical";
  /** 到点 daemon 按拒绝处理；缺省 = 未知。 */
  timeoutSecs?: number;
  /** 这条审批属于哪个会话（跨会话待办时标明来源）。 */
  sessionTitle: string | null;
}

export type ApprovalToastChoice = "allow" | "deny" | "allowAll";

/** 主进程 → 通知窗：当前该展示哪一条。 */
export interface ApprovalToastView {
  request: ApprovalToastRequest;
  /** 队列里排在这条之后的数量（>0 时显示「还有 N 个待审批」）。 */
  queued: number;
  /** 文案语言；`zh-CN` / `en`。 */
  locale: string;
}

/** 通知窗 → 主进程。 */
export const APPROVAL_TOAST_CHANNELS = {
  update: "approval-toast:update",
  decision: "approval-toast:decision",
  close: "approval-toast:close",
  locate: "approval-toast:locate",
  height: "approval-toast:height",
} as const;
