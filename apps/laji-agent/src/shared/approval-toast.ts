/**
 * 右下角通知窗的线协议（主进程 ↔ 独立 BrowserWindow）。
 *
 * 为什么单独一个窗口：Electron 的 `Notification.actions` 只在 macOS 生效，Windows 原生
 * toast 加不了动态按钮，而这里要的正是「像审批卡一样：写清是什么事 + 按钮直接处理」。
 *
 * 队列里能排四类：
 * - `approval`：工具审批，卡上直接决策（允许 / 拒绝 / 全部允许）；
 * - `questions` / `plan` / `modeSwitch`：只提示「有事等你」，点按钮回主窗处理，
 *   卡上不内联选项——和豆包那种「简要提示 + 去那边」一致。
 */

/** 与 `ApprovalInfo` 同形的子集：只带渲染一张审批通知卡需要的字段。 */
export interface ApprovalToastRequest {
  kind: "approval";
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

/**
 * 提问 / 计划 / 模式切换：应用外只讲清「什么事 + 去哪儿决定」，
 * 标题与灰字都由主进程给原料、渲染端按语言拼，避免把中文硬编码进主进程。
 */
export interface ApprovalToastPrompt {
  kind: "questions" | "plan" | "modeSwitch";
  runId: string;
  callId: string;
  /** 标题原料：问题原文 / 计划标题 / 目标模式名。 */
  headline: string;
  /** 灰字原料：计划步骤预览 / 切换后的影响。 */
  detail?: string;
  /** 提问：选项数量（灰字用）。 */
  optionCount?: number;
  multiSelect?: boolean;
  /** 提问有多步时的位置（1 基）。 */
  stepIndex?: number;
  stepCount?: number;
  sessionTitle: string | null;
}

export type ApprovalToastItem = ApprovalToastRequest | ApprovalToastPrompt;

export type ApprovalToastChoice = "allow" | "deny" | "allowAll";

/** 主进程 → 通知窗：当前该展示哪一条。 */
export interface ApprovalToastView {
  item: ApprovalToastItem;
  /** 队列里排在这条之后的数量（>0 时灰字里带「还有 N 个待处理」）。 */
  queued: number;
  /** 文案语言；`zh-CN` / `en`。 */
  locale: string;
  /** 卡片跟随的界面明暗（与主窗 `data-theme` 同源）。 */
  theme: "light" | "dark";
}

/** 通知窗 → 主进程。 */
export const APPROVAL_TOAST_CHANNELS = {
  update: "approval-toast:update",
  decision: "approval-toast:decision",
  close: "approval-toast:close",
  locate: "approval-toast:locate",
  height: "approval-toast:height",
} as const;
