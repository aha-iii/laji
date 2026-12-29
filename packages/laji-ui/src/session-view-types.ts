/**
 * 会话页（SessionView）契约。
 *
 * 一套「骨」= 一个组件，签名等于这里的 `SessionViewProps`。皮肤包通过
 * `WorkbenchSkinPackage.sessionView` 注册实现，`App.tsx` 按 `settings.workbenchSkin`
 * 决定渲染哪一套（顶栏 / 侧栏 / 消息流 / Composer 都由该组件自己排布）。
 *
 * 本类型原先内联在 `apps/laji-agent/src/renderer/components/ChatView.tsx` 的
 * `interface Props`。迁到共享包是必须的：皮肤包位于 `packages/laji-ui/src/skins`，
 * 不能反向依赖 apps 层，否则形成 `apps → skins → apps` 的循环。
 */

import type { ApprovalChoice, PlanChoice, SendOptions, ToolCancelMode } from "@laji/client-core/shared/messages";
import type { ComposerExpertOption, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import type { UiMemoryPolicy, UiSandboxScope } from "@laji/client-core/shared/run-policy";
import type { ConversationUsageSummary } from "@laji/client-core/shared/conversation-prefs";
import type { ComposerConnectorOption, ComposerSkillOption } from "./components/Composer";
import type { OpenPlanPayload } from "./components/PlanCard";
import type { AppState as ChatState, PickedFile } from "./state";

export interface SessionViewProps {
  chat: ChatState;
  /** Sidebar highlight; stable queue key while the timeline is still loading. */
  selectedSessionRootRunId: string | null;
  /** First-turn prompt from the sidebar row when the root run is not yet on the timeline. */
  selectedSessionPrompt?: string | null;
  historyOpen: boolean;
  pickedFile: PickedFile | null;
  /** 外部预填（deep link）：只写输入框，不自动发送。 */
  prefill?: { id: number; text: string } | null;
  picking: boolean;
  onSend(text: string, mode: UiMode, modelId: string, options: SendOptions): void | boolean | Promise<boolean>;
  onModeChange(mode: UiMode): void;
  onSandboxScopeChange(scope: UiSandboxScope): void;
  /** Composer 记忆档位（可选；未接线则不显示记忆控件）。 */
  memoryPolicy?: UiMemoryPolicy;
  onMemoryPolicyChange?(policy: UiMemoryPolicy): void;
  onToolSurfaceChange(surface: UiToolSurface): void;
  onModelChange(modelId: string): void;
  /** Per-model thinking effort / context window（透传给 Composer 的模型选择器详情卡）。 */
  modelEfforts?: Record<string, number>;
  onModelEffortChange?(modelId: string, budget: number): void;
  modelContexts?: Record<string, number>;
  onModelContextChange?(modelId: string, tokens: number): void;
  globalEffort?: number;
  onGlobalEffortChange?(budget: number): void;
  onPickFile(): void;
  onPasteAttach?(
    files: File[],
    origin?: "paste" | "drop",
    extraPaths?: string[],
  ): Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
  onOpenAttachment?: (path: string, line?: number, endLine?: number) => void;
  loadAttachmentPreview?: (path: string) => Promise<string | null>;
  onNewSession(): void;
  onOpenSettings(target?: "model"): void;
  /** Memory popover "manage in settings" → memory section of settings. */
  onOpenMemorySettings?: () => void;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  /** Plan card decision (`PlanProposed` → ApproveTool with the edited text). */
  onDecidePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  onDecideQuestions?(runId: string, callId: string, choice: "answer" | "skip", answer: string): void;
  onDecideModeSwitch?(runId: string, callId: string, choice: "approve" | "reject"): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  /** `surface` 选择落点："panel"（缺省）右侧变更面板，"dialog" 弹框。 */
  onOpenRunReview(runId: string, checkpointId: string, paths: string[], surface?: "panel" | "dialog"): void;
  /** 消息里的产物条 → 右侧产物面板，并定位到该轮；不传则产物条自己展开清单。 */
  onOpenArtifactsPanel?(runId: string): void;
  /** 右栏产物页此刻停在哪一轮（`null`/缺省 = 没开）：页脚入口据此显示按下状态，点击即为开关。 */
  artifactsPanelRunId?: string | null;
  /** Load another run (plan continuation) via history replay. */
  onOpenRun(runId: string): void;
  /** Open a delegated child run in the sub-agent detail modal. */
  onOpenSubagentRun(runId: string): void;
  onCloseSubagentRun(): void;
  onRestoreCheckpoint(runId: string, checkpointId: string): void;
  onViewCompactionArchive(compactionId: string): void;
  onRestartDaemon(): void;
  onReconnect(): void;
  onCancel(runId: string): void;
  /** Start a queued parallel task immediately (manual override of the concurrency cap). */
  onParallelQueueStart?(id: string): void;
  /** Drop a queued parallel task. */
  onParallelQueueRemove?(id: string): void;
  /** Rewrite a queued parallel task's prompt; only while it has not started. */
  onParallelQueueUpdate?(id: string, prompt: string): void;
  onCancelTool?(runId: string, callId: string, mode: ToolCancelMode): void;
  onCloseHistory(): void;
  onRefreshHistory(): void;
  onReplay(runId: string): void;
  onContinue(runId: string): void;
  /** 从这一轮分叉出新会话：新会话根，上下文取自该 Run 的历史。 */
  onForkRun?(runId: string, opts?: { worktree: boolean }): void;
  /** 当前工作区是 git 仓库时才给「创建工作树」入口。 */
  forkWorktreeAvailable?: boolean;
  onContinueWorking?(runId: string, followUpText?: string, mediaPaths?: string[]): void;
  onToggleCheckpoints(runId: string, open: boolean): void;
  onCompactionArchiveClosed(): void;
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  experts?: ComposerExpertOption[];
  marketExperts?: { id: string; name: string; description: string }[];
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
  onInstallExpert?(id: string): void;
  onUploadExpert?(): void;
  onManageExperts?(): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  toolDefaultsKey?: string | null;
  defaultSkills?: string[];
  defaultConnectors?: string[];
  defaultExperts?: string[];
  onToolDefaultsChange?(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  /** View → Floating Tools; hides the chat edge dock when false. */
  showFloatToolRail?: boolean;
  /** ⋯ → 隐藏工具条（桌面）。 */
  onHideFloatToolRail?: () => void;
  composerEnterWithCtrl?: boolean;
  composerBusyPolicy?: "queue" | "parallel";
  /** 并行任务排队归属；`client-queue` = 排队期不落 run。 */
  parallelQueueMode?: "client-queue" | "daemon-held";
  composerQueuedSendPolicy?: "interrupt" | "wait";
  planApproveAutoExecute?: boolean;
  /** View → Turn Navigation; in-chat gutter beside the rail. */
  showTurnNav?: boolean;
  conversationUsageSummary?: ConversationUsageSummary;
  /** 长会话时间线渲染档（设置 → 对话 → 显示）；缺省 full = 全部挂载。 */
  conversationRenderMode?: "full" | "window" | "fold";
  /** 活动流 Memory（记忆写入/会话摘要）行开关；false = 隐藏（设置 → 对话）。 */
  showMemoryRows?: boolean;
  /** 「默认收起过程」：跑完的轮次只显示结论，过程留一行可点开（桌面「对话」设置）。 */
  processDefaultCollapsed?: boolean;
  /** 最近这几轮保持展开（0 = 全部收起）。 */
  processKeepRecentTurns?: number;
  /** 活动流上下文压缩行开关；`false` = 隐藏（设置 → 对话）。 */
  showCompactRows?: boolean;
  /** 输入框上方运行状态条开关；`false` = 隐藏（设置 → 对话 → 显示）。 */
  showRunStatusBar?: boolean;
  /** 右键状态条 → 隐藏（桌面）：与上面那个开关同一条设置，不是独立的会话状态。 */
  onHideRunStatusBar?: () => void;
  /** 历史轮次懒加载（设置 → 对话 → 显示）：更早的轮次滚到顶部再向主机按需回放。 */
  lazyHistoryRuns?: boolean;
}
