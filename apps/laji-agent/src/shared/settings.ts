// Desktop settings persisted in `userData/User/settings.json` (never the API key, see
// main/secrets.ts). The model fields feed the same `ModelSettings` the VS Code
// extension derives from `nerve.agent.model.*`, so the composer picker logic is
// shared unchanged.

import type { UiMode } from "@laji/client-core/shared/model";
import type { ModelSettings } from "@laji/client-core/shared/models";
import type { DesktopUiPrefs } from "@laji/client-core/shared/desktop-ui-prefs";
// 纯 schema（无 node:fs）：这个文件同时进 renderer/webview 打包。
import { SHARED_SETTINGS_KEYS } from "@laji/client-core/shared/shared-settings-schema";
import type { SharedSettings, SharedSettingsDocument } from "@laji/client-core/shared/shared-settings-schema";

import {
  accountLabel,
  displayLabelForEntry,
  ensureModelAccounts,
  entryAccountId,
  migrateLegacyDeepseekEntry,
  migrateLegacyModels,
  profileIdFromId,
  type ModelAccount,
  type UserModelEntry,
} from "./user-models";
import { isValidSkinPackId } from "./skin-pack";
import {
  DEFAULT_SECURITY_SECTION,
  DEFAULT_STATE_KEEP_DAYS,
  normalizeProtectedPath,
  type SecuritySectionPolicy,
  type ShellIsolation,
} from "./security-config";
import type { EditorFontSizeId, HarnessFontSizeId, MonoFontId, UiFontId, UiFontSizeId } from "./typography";
import {
  normalizeComposerBusyPolicy,
  normalizeComposerQueuedSendPolicy,
  normalizeParallelQueueMode,
  normalizeConversationUsageSummary,
  normalizeConversationRenderMode,
  type ComposerBusyPolicy,
  type ComposerQueuedSendPolicy,
  type ParallelQueueMode,
  type ConversationUsageSummary,
  type ConversationRenderMode,
} from "./conversation-prefs";
import {
  defaultTimelineMetaFontSize,
  normalizeEditorFontSize,
  normalizeHarnessFontSize,
  normalizeMonoFont,
  normalizeUiFont,
  normalizeUiFontSize,
} from "./typography";

export type ThemePreference = "system" | "light" | "dark";

/** `[hints.todos].mode` —— 三档行为提示强度，与 Rust 侧 `HintMode` 一一对应。 */
export type TodosHintMode = "off" | "auto" | "always";

export type Locale = "zh-CN" | "en";

/** Desktop uses the Laji interaction skin only; persisted for migration from older state.json. */
export type UiStyle = "laji";

/** 右下角待审批卡外观（设置 → 外观 → 待审批卡片），原型见 docs/prototypes/agent-corner-card-variants.html。 */
export type ApprovalDockStyle = "stack" | "glass" | "single";
export const APPROVAL_DOCK_STYLES: readonly ApprovalDockStyle[] = ["stack", "glass", "single"];

/**
 * 工作台外壳皮肤：侧栏 / 活动条 / 文件面板 / 终端 / 顶栏。
 * 与 `uiStyle`（时间线 + Composer）分开：两者改动面与风险不同级，需要能分别切换。
 *
 * 内置只有 default / terminal；玄学、灶台等组件级风格以**皮肤包**分发
 * （`userData/skins/<id>/`，zip 动态安装，见 `shared/skin-pack.ts`）：组件骨架
 * （MysticSidebar 等）仍编译进 exe 供包声明 `skeleton` 复用，但不再作为内置皮肤注册。
 * `(string & {})` 保住字面量自动补全；合法性由 `normalizeWorkbenchSkin` 对照包注册表收口。
 */
export type WorkbenchSkin = "default" | "terminal" | (string & {});

/** 皮肤注册表。`pending` = 已留位置但样式尚未接入，设置页显示为不可选。 */
export const WORKBENCH_SKINS: readonly { id: WorkbenchSkin; pending?: true }[] = [
  { id: "default" },
  { id: "terminal" },
  { id: "glass" },
  { id: "aurora" },
  { id: "whale-pond" },
  // 「创造模式」(studio) 本次发布不上架：条目摘掉后 normalizeWorkbenchSkin 会把
  // 已选它的用户回落 default。骨架与样式仍编译在包里（BUILTIN_SKIN_IDS 保留 studio），
  // 日后用声明 skeleton=studio 的皮肤包即可重新启用。
];

/**
 * 由插件提供的皮肤：皮肤 id → 提供者插件 id。
 *
 * 这类皮肤的外观层随插件存在：插件没装（或已卸）就不应出现在皮肤列表里，
 * 已选中的也要回落 default。样式仍编译在 @laji/ui 里，这里只声明归属关系。
 */
export const PLUGIN_PROVIDED_SKINS: Readonly<Record<string, string>> = {
  "whale-pond": "com.nerve.dsh-whale-pond",
};

/** 皮肤 id → 提供它的插件 id；内置（无主）皮肤返回 undefined。 */
export function skinOwnerPlugin(skin: string): string | undefined {
  return PLUGIN_PROVIDED_SKINS[skin];
}

/** 组件骨架 id：编译进 exe、供皮肤包 `skeleton` 声明的那些（不含 default）。 */
const BUILTIN_SKIN_IDS: readonly string[] = ["terminal", "aurora", "mystic", "food", "studio"];

/**
 * 已安装皮肤包注册表（`userData/skins/` 扫描结果）。
 *
 * settings.ts 是纯 schema 模块（进 renderer 打包，无 node:fs），扫描本身在主进程
 * `main/skin-packs.ts`；两侧在启动早期把结果灌进来，`normalizeWorkbenchSkin` 才能
 * 放行包 id、拦掉已卸载/损坏的 id（回落 default），`normalizeWorkbenchSkinAccent`
 * 才能放行包声明的配色变体。
 */
let installedPacks: readonly { id: string; accents: readonly string[]; defaultAccent?: string }[] = [];

export function setInstalledPackSkins(packs: readonly { id: string; accents: readonly string[]; defaultAccent?: string }[]): void {
  installedPacks = packs.filter((p) => isValidSkinPackId(p.id));
}

export function getInstalledPackSkinIds(): readonly string[] {
  return installedPacks.map((p) => p.id);
}

export function isBuiltinWorkbenchSkin(v: string): boolean {
  return BUILTIN_SKIN_IDS.includes(v);
}

/**
 * 皮肤配色变体（accents）。与 `@laji/ui/skins` 各皮肤包的 `accents` 一一对应
 * （目前仅 terminal 提供）；未知值回落第一项。
 * 六式来源：.workbuddy/scratch/laji-tty-chrome-styles.html（同壳六肤）。
 */
export const WORKBENCH_SKIN_ACCENTS: readonly string[] = [
  "xuanjin", // mystic 玄金
  "zhusha", // mystic 朱砂
  "ziwei", // mystic 紫微
  "tanhuo", // food 炭火
  "qingci", // food 青瓷
  "lazi", // food 辣子
  "green", // V1 磷光 CRT
  "amber", // V2 琥珀 VT220
  "lajiDark", // V3 Laji 黑
  "acme", // V4 Acme / Plan9 亮色
  "lajiWhite", // V5 Laji 白
  "modern", // V6 现代 TUI（k9s/lazygit）
  "laji", // Laji 紫
];

/** 输入框工具栏可隐藏的控件；true = 隐藏。 */
export interface ComposerHiddenControls {
  /** 记忆档位（书签图标）。 */
  memory: boolean;
  /** 沙箱 scope 下拉。 */
  sandbox: boolean;
  /** 模式（Q&A / Code / Plan）。 */
  mode: boolean;
}

/** 顶栏可隐藏的按钮；true = 隐藏。键名与 `TopbarButtonId` 一致。 */
export interface TopbarHiddenControls {
  /** 左端分栏（侧边栏 ↔ 会话栏）。 */
  leftPane: boolean;
  /** 右端分栏（会话栏 ↔ 右侧面板）。 */
  rightPane: boolean;
  /** 新建会话。 */
  newChat: boolean;
  /** 重命名当前会话标题。 */
  rename: boolean;
  /** 打开编辑器。 */
  openCode: boolean;
  /** 分享 / 导出会话。 */
  share: boolean;
  /** 溢出菜单（收纳被隐藏的按钮）。 */
  more: boolean;
}

export type TopbarButtonId = keyof TopbarHiddenControls;

/** 正文字重档：加粗只抬正文与强调字重，UI 控件粗细不变。 */
export type TextWeight = "normal" | "bold";
/** 指针形态：laji = 主题箭头 + 手型（悬停按钮变手），system = 操作系统默认。 */
export type CursorSkin = "system" | "laji";
/**
 * 指针换肤总开关（暂时关掉）。
 *
 * 字段 `cursorSkin`、CSS 的 `:root[data-cursor-skin="on"]` 和两处 UI 入口都保留，
 * 只是不展示、不生效；改回 `true` 即可完整恢复，无需回滚其他代码。
 */
export const CURSOR_SKIN_ENABLED = false;

export interface DesktopSettings {
  /** Deprecated: models are managed in Agent Console; kept for state.json migration only. */
  models: UserModelEntry[];
  /**
   * 「服务商账号」：同一厂商可以加多次（不同 Key 并存），每个账号有自己的 Key 槽与可改的
   * 显示名 / 端点。`models[].accountId` 指向这里的 id。
   */
  modelAccounts: ModelAccount[];
  /** Legacy fields; unused on Desktop (catalog from daemon). */
  provider: string;
  modelId: string;
  baseUrl: string;
  presets: string[];
  /** Mode preselected for new sessions. */
  defaultMode: UiMode;
  /** Explicit `laji` path; empty = bundled sidecar → PATH → dev `target/release`. */
  daemonPath: string;
  /** Start the daemon when it is not reachable. */
  autoStartDaemon: boolean;
  theme: ThemePreference;
  locale: Locale;
  /** Chat timeline + composer interaction skin. */
  uiStyle: UiStyle;
  /** 工作台外壳皮肤；`default` = 现有这套。 */
  workbenchSkin: WorkbenchSkin;
  petDesktop: boolean;
  /** 皮肤配色变体（如 terminal 的 green/amber/laji）；仅对提供 accents 的皮肤生效。 */
  workbenchSkinAccent: string;
  /**
   * 皮肤包背景图选择：skinId → 包内图片文件名；"" = 显式无背景。
   * 未列出的皮肤缺省用包 backgrounds 第一张（声明了 backgrounds 的包开箱即有壁纸）。
   */
  workbenchSkinBg: Record<string, string>;
  /**
   * 用户自己上传的壁纸（`userData/skin-wallpapers/` 下的扁平文件名）。非空则压过皮肤包背景；
   * "" / 未设置 = 回到包背景。切皮肤不清空，所以自定义壁纸是跟着人走的。
   */
  workbenchWallpaper: string;
  /** 自定义壁纸自动轮播间隔（分钟，0 = 不轮播）。取 5 / 15 / 30 / 60 / 180。 */
  workbenchWallpaperRotateMin: number;
  /** The first-run wizard was completed (or skipped); false shows it on launch. */
  onboardingDone: boolean;
  /**
   * Usage telemetry switch. Off by default; the app never sends data anywhere —
   * on = extra diagnostic lines in `userData/logs/main.log`, nothing else.
   */
  telemetry: boolean;
  /** Keep a tray icon and hide the window to it on minimise / close instead of quitting. */
  minimizeToTray: boolean;
  /** Ghost-text tab completion in the Monaco file panel (daemon `Complete` RPC). */
  tabCompletion: boolean;
  /** Left session list rail (View → Session Navigation). */
  showSessionNav: boolean;
  /** Chat column edge dock — context layers (View → Floating Tools). */
  showFloatToolRail: boolean;
  /** In-chat turn gutter beside the rail (View → Turn Navigation). */
  showTurnNav: boolean;
  /** Right-edge tool activity bar — the permanent strip with 目录/文件/终端/变更/提交/Git (View → Activity Bar). */
  showActivityStrip: boolean;
  /**
   * 右侧文件面板左栏（工作区目录树）是否展开。默认收起，点文件只看内容；
   * 这里记住用户手动开合的选择，跨重启、跨工作区都不重置。
   */
  panelFileTreeOpen: boolean;
  /** 记忆画像归纳：daemon 空闲时用 LLM 从历史会话归纳跨项目偏好。 */
  memoryInductionEnabled: boolean;
  /** 攒够多少个已终结会话才允许跑一次归纳。 */
  memoryInductionMinSessions: number;
  /** 两次归纳之间至少间隔多少小时。 */
  memoryInductionIntervalHours: number;
  /** 顶栏按钮显隐（设置 → 通用 → 界面 可改）。 */
  topbarHidden: TopbarHiddenControls;
  /**
   * Sidebar「在编辑器中打开」目标：固定为 laji-vscode（Code OSS）。
   * `embedded` 仅作 state.json 迁移占位，normalize 时一律转为 `vscode`。
   */
  editorWorkbench: "vscode" | "embedded";
  /** Daemon 同步的 profile 名；在此列表中的条目在设置页显示为已停用。 */
  disabledDaemonProfiles: string[];
  /** 根 Run 墙钟上限（秒）。随 CreateRun 发出。 */
  maxWallSeconds: number;
  /** 根 Run 工具调用上限。 */
  maxToolCalls: number;
  /** 根 Run 单次模型输出 token 上限。 */
  maxOutputTokens: number;
  /** 子 Run 模型轮次上限，写入 config.toml `[runtime]`。 */
  subagentMaxTurns: number;
  /** 子 Run 工具调用上限，写入 config.toml `[runtime]`。 */
  subagentMaxToolCalls: number;
  /** 子 Run 墙钟上限（秒，0 = 跟随父 Run 剩余时间），写入 config.toml `[runtime]`。 */
  subagentMaxWallSeconds: number;
  /** 子 Run 单次模型输出 token 上限（0 = 沿用父 Run），写入 config.toml `[runtime]`。 */
  subagentMaxOutputTokens: number;
  /** 子 agent 递归深度上限（根 Run 深度 0）；达到上限的 Run 不再提供 spawn_subagent。 */
  maxSubagentDepth: number;
  /** 单父 Run 同时挂着的后台（detached）子 agent 上限；写入 config.toml `[runtime]`，0 = 不限。 */
  maxDetachedSubagentsPerParent: number;
  /** 上下文压力压缩触发线（占模型窗口百分比，0 = 关闭），写入 config.toml `[context]`。 */
  compactPressurePct: number;
  /** 压缩时保留最近 assistant 轮次原文条数。 */
  compactKeepRecentTurns: number;
  /** 工具结果进模型的字节顶（超限落盘 `.laji/tool-results/` 只留预览）。 */
  toolResultInlineMaxBytes: number;
  /** 落盘后进模型的预览字节。 */
  toolResultSpillPreviewBytes: number;
  /** 单次 read_file 写入模型的字符顶（0 = 仅行数限制）。 */
  readPageMaxChars: number;
  /** Computer Use：启用总开关。 */
  computerUseEnabled: boolean;
  /** Computer Use：操作前确认方式。 */
  computerUseAskPolicy: "always_ask" | "per_app" | "allow_all";
  /** Computer Use：移动鼠标或双击 Esc 自动接管暂停。 */
  computerUseTakeoverOnInput: boolean;
  /** Computer Use：发送/支付/删除/提交等敏感动作前询问确认。 */
  computerUseConfirmSensitive: boolean;
  /** Computer Use：显示窗口流光边框。 */
  computerUseShowGlow: boolean;
  /** Computer Use：显示点击波纹与控件高亮。 */
  computerUseShowRipple: boolean;
  /** Computer Use：显示顶部悬浮控制条。 */
  computerUseShowControlBar: boolean;
  /** Computer Use：单次任务最长运行时间（秒，默认 300s = 5 分钟）。 */
  computerUseTimeoutSecs: number;
  /** Computer Use：单次任务最大轮次（默认 24）。 */
  computerUseMaxRounds: number;
  /** Computer Use：开发者模式——启用完整 CDP 访问权限（默认关；开启后浏览器/Electron 优先走 L1 CDP，失败自动降级到 L2 AX → L3 视觉）。 */
  computerUseEnableCdp: boolean;
  computerUseCalibrate: boolean;
  /** Computer Use：独立视觉规划模型 profile（留空 = 跟随主模型）。 */
  computerUsePlannerProfile: string;
  /** Computer Use：独立快速判断模型 profile（留空 = 自动选择）。 */
  computerUseDecideProfile: string;
  /** Computer Use：独立坐标定位模型 profile（留空 = 跟随规划模型）。 */
  computerUseGroundProfile: string;
  /** 界面字号（`--laji-font-size` / 助手正文基准）。 */
  uiFontSize: UiFontSizeId;
  /** 正文字重（`--laji-text-weight` / 强调 `--nv-answer-em-weight`）。 */
  textWeight: TextWeight;
  /** 指针形态：laji = 主题箭头 + 手型，system = 跟随操作系统。 */
  cursorSkin: CursorSkin;
  /** 步骤条字号（`--as-fs-harness`）。 */
  harnessFontSize: HarnessFontSizeId;
  /** 时间线副文案（Explore 统计、+N、Todo 组头说明等，`--laji-as-secondary`）。 */
  timelineMetaFontSize: HarnessFontSizeId;
  /** 代码字号（`--laji-editor-font-size`）。 */
  editorFontSize: EditorFontSizeId;
  uiFont: UiFontId;
  monoFont: MonoFontId;
  /** Ctrl+Enter 发送；关闭时 Enter 发送、Shift+Enter 换行。 */
  composerCtrlEnterSend: boolean;
  /** 运行中收到新消息时的策略。 */
  composerBusyPolicy: ComposerBusyPolicy;
  /** 排队消息开始发送时是否并行中断当前任务（仅 busy=queue 时生效）。 */
  composerQueuedSendPolicy: ComposerQueuedSendPolicy;
  /**
   * 并行任务的排队归属：`client-queue` = 排队期不落 run（消息只留在本地队列，
   * 放行时才 CreateRun）；`daemon-held` = 旧语义。见
   * docs/design/parallel-queue-client-side.md。
   */
  parallelQueueMode: ParallelQueueMode;
  /** 引擎重连后自动续跑未结束任务（预留；当前由 daemon 恢复流）。 */
  resumeRunsAfterReconnect: boolean;
  /** Plan 批准后免二次确认，直接进入执行。 */
  planApproveAutoExecute: boolean;
  /**
   * 权限档位（审批模式 / 沙箱）在 Run 进行中切换时的生效时机：
   *
   * - `true`（默认）：经 daemon `SetRunPolicy` 热切换当前 Run，后续工具调用、提示词与
   *   工具表立刻按新策略走（已开始的工具批不中断）；
   * - `false`（旧行为）：只在**下一次发送 / 下一次会话**生效。
   *
   * 纯客户端开关：关闭时根本不发 RPC，daemon 不需要读配置（避免两套真相源）。
   */
  livePolicySwitch: boolean;
  /** 对话内用量摘要展示时机（预留 UI 开关）。 */
  conversationUsageSummary: ConversationUsageSummary;
  /**
   * 长会话时间线渲染档：`window` 只挂载视口附近的终态轮次（远处用等高占位），`fold` 把远端
   * 终态轮折成一行摘要，`full` 全部挂载（回退）。默认 `window`。
   */
  conversationRenderMode: ConversationRenderMode;
  /**
   * 右下角待审批卡外观：`stack` 紧凑行（默认）/ `glass` 玻璃分段 / `single` 一次一张。
   * 纯本地外观，不写 config.toml。
   */
  approvalDockStyle: ApprovalDockStyle;
  /** 活动流里的 Memory（记忆写入/会话摘要）行；默认隐藏。 */
  showMemoryRows: boolean;
  /** 活动流里的上下文压缩行；默认隐藏。 */
  showCompactRows: boolean;
  /** 输入框上方的运行状态条（当前动作 + 俏皮话 + ◇消耗/时长）；默认显示。 */
  showRunStatusBar: boolean;
  /**
   * 历史轮次懒加载：打开会话只回放最新的几轮，更早的轮次滚到顶部再按需回放。
   * 默认关闭（更早的轮次在后台并行回放）。
   */
  conversationLazyHistory: boolean;
  /**
   * 打开会话时立即加载并渲染的最新**已结束**轮次数（设置 → 对话 → 显示）。默认 1。
   *
   * 它决定「打开瞬间就位多少历史」：调大首屏上方更满，但首次出现更晚；更早的轮次仍由视口
   * 按需补。懒加载关闭时不生效（那条路用 HISTORY_IMMEDIATE_TAIL）。
   */
  conversationImmediateTurns: number;
  /** 默认收起过程：跑完的轮次只显示结论，过程留一行「工作过程 · N 步」可点开。 */
  processDefaultCollapsed: boolean;
  /** 最近这几轮保持展开（0–50；0 = 全部收起）。 */
  processKeepRecentTurns: number;
  /** 输入框工具栏隐藏项（设置 → 对话 → 输入框工具栏）。 */
  composerHidden: ComposerHiddenControls;
  /** 启用自然月费用预算上限（本机提醒；拦截新建任务待接 usage 校验）。 */
  monthlyBudgetEnabled: boolean;
  /** 月度预算（USD，1–10000）。 */
  monthlyBudgetUsd: number;
  /** 联网工具需手动确认（写入 config.toml `[permissions].network_confirm`）。 */
  networkConfirm: boolean;
  /** 联网免确认域名白名单（`[permissions].network_allow_domains`）。 */
  networkAllowDomains: string[];
  /**
   * 「始终放行」的规则（`[permissions].allow`）。
   *
   * `undefined` = **尚未接管**：配置文件里可能还有用户手写的规则，首次启动会读回来
   * （`readPermissionRules`）再交给设置页维护。接管后即为 `[]` 或具体规则。
   */
  allowRules?: string[];
  /** 「始终拒绝」的自定义规则（`[permissions].deny`）；内置硬拒不可增删。 */
  denyRules?: string[];
  /** 命令子进程隔离（写入 `[runtime].sandbox`）；`platform` = 不干预，用 daemon 平台默认。 */
  shellIsolation: ShellIsolation;
  /** 是否落本机审计日志（写入 `[daemon].audit_log`）。 */
  auditLog: boolean;
  /**
   * `state.db` 会话保留天数（写入 `[daemon].state_keep_days`）；默认 30，0 = 永久。
   *
   * `run_events` 是只增表，库里堆到十 GB 后一次 `COUNT(*)` 就要 31 秒，界面会直接未响应。
   * daemon 启动时按会话粒度删掉最后活动早于 N 天的会话（连带 events / checkpoints）。
   */
  stateKeepDays: number;
  /**
   * 待办清单（todo）提示档位，写入 config.toml `[hints.todos].mode`。
   *
   * - `off`：撤掉 `builtin:update_todos` 工具与 `# Task list` 提示词段，模型不再建清单。
   * - `auto`（默认）：工具与精简提示保留，只在 ≥`todosMinSteps` 步的任务上建清单。
   * - `always`：完整 UI 协议，每步必经 `in_progress`，清单在结论前单独收尾。
   *
   * 专家 `tool_allowlist` 显式点名该工具时会盖过 `off`——不静默剥夺专家能力。
   */
  todosHint: TodosHintMode;
  /** `auto` 档的建单门槛（步数，2–10），写入 `[hints.todos].min_steps`。 */
  todosMinSteps: number;
  /**
   * 安全闸门（写入 config.toml `[security]`）。与 `[permissions]` 分开：`[permissions]`
   * 是「用户偏好」，这一份是**判定高于放行规则**的硬底线，daemon 侧由独立引擎执行。
   */
  security: SecuritySectionPolicy;
}

export const DEFAULT_SETTINGS: DesktopSettings = {
  models: [],
  modelAccounts: [],
  provider: "",
  modelId: "",
  baseUrl: "",
  presets: [],
  defaultMode: "auto",
  daemonPath: "",
  autoStartDaemon: true,
  theme: "system",
  locale: "zh-CN",
  uiStyle: "laji",
  workbenchSkin: "default",
  petDesktop: false,
  workbenchSkinAccent: "green",
  workbenchSkinBg: {},
  workbenchWallpaper: "",
  workbenchWallpaperRotateMin: 0,
  onboardingDone: false,
  telemetry: false,
  minimizeToTray: true,
  tabCompletion: true,
  showSessionNav: true,
  showFloatToolRail: true,
  showTurnNav: true,
  showActivityStrip: true,
  panelFileTreeOpen: false,
  memoryInductionEnabled: false,
  memoryInductionMinSessions: 20,
  memoryInductionIntervalHours: 24,
  topbarHidden: { leftPane: false, rightPane: false, newChat: false, rename: false, openCode: false, share: false, more: false },
  editorWorkbench: "vscode",
  disabledDaemonProfiles: [],
  maxWallSeconds: 3600,
  maxToolCalls: 5000,
  maxOutputTokens: 8192,
  subagentMaxTurns: 30,
  subagentMaxToolCalls: 200,
  subagentMaxWallSeconds: 600,
  subagentMaxOutputTokens: 8192,
  maxSubagentDepth: 2,
  maxDetachedSubagentsPerParent: 4,
  compactPressurePct: 85,
  compactKeepRecentTurns: 6,
  toolResultInlineMaxBytes: 32_768,
  toolResultSpillPreviewBytes: 2_048,
  readPageMaxChars: 32_000,
  computerUseEnabled: true,
  computerUseAskPolicy: "per_app",
  computerUseTakeoverOnInput: true,
  computerUseConfirmSensitive: true,
  computerUseShowGlow: true,
  computerUseShowRipple: true,
  computerUseShowControlBar: true,
  computerUseTimeoutSecs: 300,
  computerUseMaxRounds: 24,
  computerUseEnableCdp: false,
  computerUseCalibrate: false,
  computerUsePlannerProfile: "",
  computerUseDecideProfile: "",
  computerUseGroundProfile: "",
  uiFontSize: "14",
  textWeight: "normal",
  cursorSkin: "system",
  harnessFontSize: "14",
  timelineMetaFontSize: "13",
  editorFontSize: "12.5",
  uiFont: "system",
  monoFont: "cascadia",
  composerCtrlEnterSend: false,
  composerBusyPolicy: "queue",
  composerQueuedSendPolicy: "interrupt",
  parallelQueueMode: "client-queue",
  resumeRunsAfterReconnect: true,
  planApproveAutoExecute: false,
  livePolicySwitch: true,
  conversationUsageSummary: "auto",
  conversationRenderMode: "window",
  approvalDockStyle: "stack",
  showMemoryRows: false,
  showCompactRows: false,
  showRunStatusBar: true,
  // Opening a finished session is far cheaper this way: the host replays the newest turn and defers
  // the rest to `loadOlderTurns`/`loadRun` as the reader scrolls up. Off, every turn of the chain is
  // streamed back even though the pane already has the content from the disk projection.
  conversationLazyHistory: true,
  conversationImmediateTurns: 1,
  processDefaultCollapsed: true,
  processKeepRecentTurns: 1,
  composerHidden: { memory: false, sandbox: false, mode: false },
  monthlyBudgetEnabled: true,
  monthlyBudgetUsd: 50,
  networkConfirm: true,
  networkAllowDomains: [],
  shellIsolation: "platform",
  auditLog: true,
  stateKeepDays: DEFAULT_STATE_KEEP_DAYS,
  todosHint: "auto",
  todosMinSteps: 3,
  security: cloneSecuritySection(DEFAULT_SECURITY_SECTION),
};

const UI_MODES: readonly UiMode[] = ["ask", "auto", "readonly", "plan"];
/** 亮色/暗色只对 default 皮肤有意义（terminal/皮肤包固定配色），选择器挂在皮肤设置页。 */
export const THEMES: readonly ThemePreference[] = ["system", "light", "dark"];
const LOCALES: readonly Locale[] = ["zh-CN", "en"];

/** 自定义壁纸允许的扩展名（主进程扫目录用同一份白名单，两边口径不能分叉）。 */
export const WALLPAPER_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
/** 壁纸自动轮播的间隔档位（分钟），0 = 不轮播。 */
export const WALLPAPER_ROTATE_MIN: readonly number[] = [0, 5, 15, 30, 60, 180];

/** 轮换序列里的一个位置：包背景或用户上传的壁纸。 */
export interface RotateSlot {
  kind: "pack" | "user";
  file: string;
}

/**
 * 自动轮播的下一张：把「皮肤包 backgrounds」和「自己上传的壁纸」拼成一个序列，
 * 从当前生效项往后走一格（到尾部绕回头部）。
 *
 * 抽成纯函数是为了能直接测顺序，不用等 5 分钟定时器。返回 null 表示本轮不动：
 * 序列不足两张、或用户显式选了「无背景」（那是主动关掉壁纸，不应被轮播覆盖）。
 */
export function nextBackgroundInRotation(input: {
  packBackgrounds: readonly string[];
  defaultBackground: string | undefined;
  /** workbenchSkinBg[packId]：undefined = 未选，"" = 显式无背景。 */
  chosen: string | undefined;
  /** 用户壁纸文件名（主进程扫描顺序）。 */
  wallpapers: readonly string[];
  /** workbenchWallpaper："" = 当前用包背景。 */
  currentWallpaper: string;
}): RotateSlot | null {
  const { packBackgrounds, defaultBackground, chosen, wallpapers, currentWallpaper } = input;
  if (currentWallpaper === "" && chosen === "") return null;
  const pool: RotateSlot[] = [
    ...packBackgrounds.map((f) => ({ kind: "pack" as const, file: f })),
    ...wallpapers.map((f) => ({ kind: "user" as const, file: f })),
  ];
  if (pool.length < 2) return null;
  const packFile =
    chosen !== undefined && packBackgrounds.includes(chosen) ? chosen : (defaultBackground ?? packBackgrounds[0] ?? "");
  const curIdx =
    currentWallpaper !== ""
      ? pool.findIndex((s) => s.kind === "user" && s.file === currentWallpaper)
      : pool.findIndex((s) => s.kind === "pack" && s.file === packFile);
  return pool[(curIdx + 1) % pool.length] ?? null;
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

/** 未知值或暂不可用的皮肤回落默认，不抛错。包皮肤必须已在注册表里（防已卸载残留）。 */
function normalizeWorkbenchSkin(v: unknown): WorkbenchSkin {
  if (typeof v !== "string") return DEFAULT_SETTINGS.workbenchSkin;
  if (WORKBENCH_SKINS.some((s) => !s.pending && s.id === v)) return v;
  if (installedPacks.some((p) => p.id === v)) return v;
  return DEFAULT_SETTINGS.workbenchSkin;
}

/**
 * 内置皮肤的配色变体表，与 `@laji/ui/skins` 的 `SKIN_PACKAGES[id].accents` 一致
 * （`test/skin-packages.test.ts` 锁住两边相等；shared 不直接 import @laji/ui，
 * 避免把 React 组件拖进主进程 bundle）。default 无变体——它跟主题走。
 */
const BUILTIN_SKIN_ACCENTS: Readonly<Record<string, readonly string[]>> = {
  default: [],
  terminal: ["green", "amber", "lajiDark", "acme", "lajiWhite", "modern", "laji"],
  aurora: ["sakura", "sky", "mint", "lilac"],
  mystic: ["xuanjin", "zhusha", "ziwei"],
  food: ["tanhuo", "qingci", "lazi"],
  glass: [
    "abyss",
    "graphite",
    "paper",
    "calm",
    "aurora",
    "celadon",
    "verdigris",
    "mint",
    "coral",
    "lilac",
    "polar",
    "seaglass",
    "dawn",
    "moss",
  ],
};

/** 某皮肤下的有效配色变体表：已安装皮肤包走 skin.json 声明，内置走上表；无变体（default）返回空。 */
export function skinAccentChoices(skin: WorkbenchSkin): readonly string[] {
  return installedPacks.find((p) => p.id === skin)?.accents ?? BUILTIN_SKIN_ACCENTS[skin] ?? [];
}

/**
 * 内置皮肤声明的整壳主题，与 `@laji/ui/skins` 的 `SKIN_PACKAGES[id].theme` 一致
 * （`test/skin-packages.test.ts` 锁住两边相等）。
 *
 * 用到它的皮肤 = 配色不可能在亮色下成立：浅色主题有一批 `[data-theme="light"]`
 * 硬编码白底，会把侧栏选中项 / 发送键 / 卡片压成白底白字。
 * 包皮肤的同名能力走 `packThemeFor()`；渲染端取 `packThemeFor() ?? builtinSkinTheme() ?? resolveTheme()`。
 */
const BUILTIN_SKIN_THEME: Readonly<Record<string, "dark" | "light">> = {
  "whale-pond": "dark",
  glass: "dark",
};

/**
 * 皮肤内深浅混排的例外表：键为皮肤 id，值为「变体 → 主题」。
 * 与 `SKIN_PACKAGES[id].themeByAccent` 一致（同一个测试锁住两边）。
 * glass 的四套亮色玻璃靠它拿到 `data-theme="light"`，否则浅色变体下
 * 仍会命中 `[data-theme="dark"]` 的硬编码底色。
 */
const BUILTIN_SKIN_THEME_BY_ACCENT: Readonly<Record<string, Readonly<Record<string, "dark" | "light">>>> = {
  glass: {
    paper: "light",
    seaglass: "light",
    dawn: "light",
    moss: "light",
  },
};

/**
 * 内置皮肤强制主题；未声明 / 非内置返回 undefined（= 跟随用户主题）。
 * 传了 `accent` 时先查该皮肤的变体例外表，再回落到皮肤级声明。
 */
export function builtinSkinTheme(skin: string, accent?: string): "dark" | "light" | undefined {
  if (accent !== undefined) {
    const byAccent = BUILTIN_SKIN_THEME_BY_ACCENT[skin]?.[accent];
    if (byAccent !== undefined) return byAccent;
  }
  return BUILTIN_SKIN_THEME[skin];
}

/**
 * 皮肤包背景图选择表：键 = 皮肤包 id，值 = 包内图片文件名（"" = 显式无背景）。
 * 只保留合法键值对：皮肤 id 走包 id 同款白名单，文件名扁平无路径分隔。
 */
function normalizeWorkbenchSkinBg(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(k)) continue;
    if (typeof v !== "string" || v.length > 128 || v.includes("/") || v.includes("\\")) continue;
    out[k] = v;
  }
  return out;
}

/**
 * 配色必须对照「当前皮肤」的变体表校验：切皮肤后残留的旧变体
 * （如 terminal 的 lajiDark 落到 tianjige）是死值——CSS 无对应变体、
 * 设置 UI 无选中态。回落到该皮肤第一项。default 无变体表时沿用
 * 平铺白名单保留历史值（default 的 CSS 不消费 data-skin-accent）。
 */
function normalizeWorkbenchSkinAccent(skin: WorkbenchSkin, v: unknown): string {
  const choices = skinAccentChoices(skin);
  if (choices.length > 0) {
    if (typeof v === "string" && choices.includes(v)) return v;
    // 包声明了缺省变体（skin.json defaultAccent）→ 用它，否则回落第一项。
    const packDefault = installedPacks.find((p) => p.id === skin)?.defaultAccent;
    return packDefault !== undefined && choices.includes(packDefault) ? packDefault : (choices[0] ?? "");
  }
  const fallback = WORKBENCH_SKIN_ACCENTS[0] ?? "green";
  return typeof v === "string" && WORKBENCH_SKIN_ACCENTS.includes(v) ? v : fallback;
}

/**
 * 自定义壁纸文件名：扁平名 + 图片扩展名白名单（与主进程扫描同口径）。
 * 非法 / 带路径 / 空 → ""（回落包背景）。
 */
function normalizeWallpaperName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  if (raw.length === 0 || raw.length > 160) return "";
  if (raw.includes("/") || raw.includes("\\")) return "";
  return WALLPAPER_EXT.test(raw) ? raw : "";
}

/** 轮播间隔只接受固定几档；其它值（历史脏数据、负数）→ 关闭。 */
function normalizeWallpaperRotate(raw: unknown): number {
  return typeof raw === "number" && WALLPAPER_ROTATE_MIN.includes(raw) ? raw : 0;
}

function normalizeComposerHidden(raw: unknown): ComposerHiddenControls {
  const d = DEFAULT_SETTINGS.composerHidden;
  if (raw === null || typeof raw !== "object") return { ...d };
  const o = raw as Record<string, unknown>;
  return {
    memory: typeof o.memory === "boolean" ? o.memory : d.memory,
    sandbox: typeof o.sandbox === "boolean" ? o.sandbox : d.sandbox,
    mode: typeof o.mode === "boolean" ? o.mode : d.mode,
  };
}

function normalizeTopbarHidden(raw: unknown): TopbarHiddenControls {
  const d = DEFAULT_SETTINGS.topbarHidden;
  if (raw === null || typeof raw !== "object") return { ...d };
  const o = raw as Record<string, unknown>;
  const pick = (k: TopbarButtonId) => (typeof o[k] === "boolean" ? (o[k] as boolean) : d[k]);
  return {
    leftPane: pick("leftPane"),
    rightPane: pick("rightPane"),
    newChat: pick("newChat"),
    rename: pick("rename"),
    openCode: pick("openCode"),
    share: pick("share"),
    more: pick("more"),
  };
}

function parseUserModels(raw: unknown): UserModelEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: UserModelEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const rawId = str(o.id, "").trim();
    const presetId = str(o.presetId, "").trim();
    const modelId = str(o.modelId, "").trim();
    if (rawId === "" || presetId === "" || modelId === "") continue;
    out.push({
      id: profileIdFromId(rawId, presetId, modelId),
      presetId: presetId as UserModelEntry["presetId"],
      modelId,
      baseUrl: str(o.baseUrl, "").trim(),
      enabled: typeof o.enabled === "boolean" ? o.enabled : true,
      name: str(o.name, "").trim() || undefined,
      accountId: str(o.accountId, "").trim() || undefined,
    });
  }
  return migrateLegacyDeepseekEntry(out);
}

function parseModelAccounts(raw: unknown): ModelAccount[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelAccount[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = str(o.id, "").trim();
    const presetId = str(o.presetId, "").trim();
    if (id === "" || presetId === "" || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      presetId: presetId as ModelAccount["presetId"],
      name: str(o.name, "").trim() || undefined,
      baseUrl: str(o.baseUrl, "").trim() || undefined,
    });
  }
  return out;
}

/** Coerce arbitrary JSON into a valid settings object; unknown or malformed fields fall back to defaults. */
export function normalizeSettings(raw: unknown): DesktopSettings {
  if (raw === null || typeof raw !== "object") {
    return { ...DEFAULT_SETTINGS, security: cloneSecuritySection(DEFAULT_SECURITY_SECTION) };
  }
  const o = raw as Record<string, unknown>;
  const mode = o.defaultMode;
  const theme = o.theme;
  const workbenchSkin = normalizeWorkbenchSkin(o.workbenchSkin);
  const locale = o.locale;
  const parsedModels = parseUserModels(o.models);
  // Existing `models` (including an explicit empty list) takes precedence over legacy fields.
  const models = parsedModels ?? migrateLegacyModels(
    str(o.provider, ""),
    str(o.modelId, ""),
    str(o.baseUrl, ""),
    Array.isArray(o.presets) ? o.presets.filter((preset): preset is string => typeof preset === "string") : [],
  );
  // 旧 settings 没有 `modelAccounts`：按已存在的 profile 补出来，否则编辑 / 改名无从下手。
  const modelAccounts = ensureModelAccounts(models, parseModelAccounts(o.modelAccounts));
  return {
    models,
    modelAccounts,
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [],
    defaultMode: UI_MODES.includes(mode as UiMode) ? (mode as UiMode) : DEFAULT_SETTINGS.defaultMode,
    daemonPath: str(o.daemonPath, DEFAULT_SETTINGS.daemonPath).trim(),
    autoStartDaemon: typeof o.autoStartDaemon === "boolean" ? o.autoStartDaemon : DEFAULT_SETTINGS.autoStartDaemon,
    theme: THEMES.includes(theme as ThemePreference) ? (theme as ThemePreference) : DEFAULT_SETTINGS.theme,
    locale: LOCALES.includes(locale as Locale) ? (locale as Locale) : DEFAULT_SETTINGS.locale,
    uiStyle: DEFAULT_SETTINGS.uiStyle,
    workbenchSkin,
    petDesktop: bool(o.petDesktop, DEFAULT_SETTINGS.petDesktop),
    workbenchSkinAccent: normalizeWorkbenchSkinAccent(workbenchSkin, o.workbenchSkinAccent),
    workbenchSkinBg: normalizeWorkbenchSkinBg(o.workbenchSkinBg),
    workbenchWallpaper: normalizeWallpaperName(o.workbenchWallpaper),
    workbenchWallpaperRotateMin: normalizeWallpaperRotate(o.workbenchWallpaperRotateMin),
    onboardingDone: bool(o.onboardingDone, DEFAULT_SETTINGS.onboardingDone),
    telemetry: bool(o.telemetry, DEFAULT_SETTINGS.telemetry),
    minimizeToTray: bool(o.minimizeToTray, DEFAULT_SETTINGS.minimizeToTray),
    tabCompletion: bool(o.tabCompletion, DEFAULT_SETTINGS.tabCompletion),
    showSessionNav: bool(o.showSessionNav, DEFAULT_SETTINGS.showSessionNav),
    showFloatToolRail: bool(o.showFloatToolRail, DEFAULT_SETTINGS.showFloatToolRail),
    showTurnNav: bool(o.showTurnNav, DEFAULT_SETTINGS.showTurnNav),
    showActivityStrip: bool(o.showActivityStrip, DEFAULT_SETTINGS.showActivityStrip),
    panelFileTreeOpen: bool(o.panelFileTreeOpen, DEFAULT_SETTINGS.panelFileTreeOpen),
    memoryInductionEnabled: bool(o.memoryInductionEnabled, DEFAULT_SETTINGS.memoryInductionEnabled),
    memoryInductionMinSessions: clampInt(
      o.memoryInductionMinSessions,
      DEFAULT_SETTINGS.memoryInductionMinSessions,
      1,
      1000,
    ),
    memoryInductionIntervalHours: clampInt(
      o.memoryInductionIntervalHours,
      DEFAULT_SETTINGS.memoryInductionIntervalHours,
      1,
      168,
    ),
    topbarHidden: normalizeTopbarHidden(o.topbarHidden),
    editorWorkbench:
      o.editorWorkbench === "embedded" || o.editorWorkbench === "vscode"
        ? "vscode"
        : DEFAULT_SETTINGS.editorWorkbench,
    disabledDaemonProfiles: parseDisabledDaemonProfiles(o.disabledDaemonProfiles),
    maxWallSeconds: clampInt(o.maxWallSeconds, DEFAULT_SETTINGS.maxWallSeconds, 1, 86_400),
    maxToolCalls: clampInt(o.maxToolCalls, DEFAULT_SETTINGS.maxToolCalls, 1, 10_000),
    maxOutputTokens: clampInt(o.maxOutputTokens, DEFAULT_SETTINGS.maxOutputTokens, 1, 200_000),
    subagentMaxTurns: clampInt(o.subagentMaxTurns, DEFAULT_SETTINGS.subagentMaxTurns, 1, 200),
    subagentMaxToolCalls: clampInt(o.subagentMaxToolCalls, DEFAULT_SETTINGS.subagentMaxToolCalls, 1, 5_000),
    subagentMaxWallSeconds: clampInt(o.subagentMaxWallSeconds, DEFAULT_SETTINGS.subagentMaxWallSeconds, 0, 86_400),
    subagentMaxOutputTokens: clampInt(o.subagentMaxOutputTokens, DEFAULT_SETTINGS.subagentMaxOutputTokens, 1, 200_000),
    maxSubagentDepth: clampInt(o.maxSubagentDepth, DEFAULT_SETTINGS.maxSubagentDepth, 0, 10),
    maxDetachedSubagentsPerParent: clampInt(
      o.maxDetachedSubagentsPerParent,
      DEFAULT_SETTINGS.maxDetachedSubagentsPerParent,
      0,
      32,
    ),
    compactPressurePct: clampInt(o.compactPressurePct, DEFAULT_SETTINGS.compactPressurePct, 0, 95),
    compactKeepRecentTurns: clampInt(o.compactKeepRecentTurns, DEFAULT_SETTINGS.compactKeepRecentTurns, 1, 100),
    toolResultInlineMaxBytes: clampInt(o.toolResultInlineMaxBytes, DEFAULT_SETTINGS.toolResultInlineMaxBytes, 4_096, 1_048_576),
    toolResultSpillPreviewBytes: clampInt(o.toolResultSpillPreviewBytes, DEFAULT_SETTINGS.toolResultSpillPreviewBytes, 512, 65_536),
    readPageMaxChars: clampInt(o.readPageMaxChars, DEFAULT_SETTINGS.readPageMaxChars, 0, 200_000),
    computerUseEnabled: bool(o.computerUseEnabled, DEFAULT_SETTINGS.computerUseEnabled),
    computerUseAskPolicy:
      o.computerUseAskPolicy === "always_ask" || o.computerUseAskPolicy === "allow_all"
        ? o.computerUseAskPolicy
        : DEFAULT_SETTINGS.computerUseAskPolicy,
    computerUseTakeoverOnInput: bool(o.computerUseTakeoverOnInput, DEFAULT_SETTINGS.computerUseTakeoverOnInput),
    computerUseConfirmSensitive: bool(o.computerUseConfirmSensitive, DEFAULT_SETTINGS.computerUseConfirmSensitive),
    computerUseShowGlow: bool(o.computerUseShowGlow, DEFAULT_SETTINGS.computerUseShowGlow),
    computerUseShowRipple: bool(o.computerUseShowRipple, DEFAULT_SETTINGS.computerUseShowRipple),
    computerUseShowControlBar: bool(o.computerUseShowControlBar, DEFAULT_SETTINGS.computerUseShowControlBar),
    computerUseTimeoutSecs: clampInt(
      o.computerUseTimeoutSecs,
      DEFAULT_SETTINGS.computerUseTimeoutSecs,
      60,
      7_200,
    ),
    computerUseEnableCdp: bool(o.computerUseEnableCdp, DEFAULT_SETTINGS.computerUseEnableCdp),
    computerUseCalibrate: bool(o.computerUseCalibrate, DEFAULT_SETTINGS.computerUseCalibrate),
    computerUsePlannerProfile:
      typeof o.computerUsePlannerProfile === "string"
        ? o.computerUsePlannerProfile.trim().slice(0, 128)
        : DEFAULT_SETTINGS.computerUsePlannerProfile,
    computerUseDecideProfile:
      typeof o.computerUseDecideProfile === "string"
        ? o.computerUseDecideProfile.trim().slice(0, 128)
        : DEFAULT_SETTINGS.computerUseDecideProfile,
    computerUseGroundProfile:
      typeof o.computerUseGroundProfile === "string"
        ? o.computerUseGroundProfile.trim().slice(0, 128)
        : DEFAULT_SETTINGS.computerUseGroundProfile,
    computerUseMaxRounds: clampInt(
      o.computerUseMaxRounds,
      DEFAULT_SETTINGS.computerUseMaxRounds,
      1,
      200,
    ),
    uiFontSize: normalizeUiFontSize(o.uiFontSize, DEFAULT_SETTINGS.uiFontSize),
    textWeight: o.textWeight === "bold" ? "bold" : DEFAULT_SETTINGS.textWeight,
    cursorSkin: o.cursorSkin === "laji" ? "laji" : DEFAULT_SETTINGS.cursorSkin,
    harnessFontSize: normalizeHarnessFontSize(o.harnessFontSize, DEFAULT_SETTINGS.harnessFontSize),
    timelineMetaFontSize: normalizeHarnessFontSize(
      o.timelineMetaFontSize,
      defaultTimelineMetaFontSize(normalizeUiFontSize(o.uiFontSize, DEFAULT_SETTINGS.uiFontSize)),
    ),
    editorFontSize: normalizeEditorFontSize(o.editorFontSize, DEFAULT_SETTINGS.editorFontSize),
    uiFont: normalizeUiFont(o.uiFont, DEFAULT_SETTINGS.uiFont),
    monoFont: normalizeMonoFont(o.monoFont, DEFAULT_SETTINGS.monoFont),
    composerHidden: normalizeComposerHidden(o.composerHidden),
    composerCtrlEnterSend: bool(o.composerCtrlEnterSend, DEFAULT_SETTINGS.composerCtrlEnterSend),
    composerBusyPolicy: normalizeComposerBusyPolicy(o.composerBusyPolicy, DEFAULT_SETTINGS.composerBusyPolicy),
    composerQueuedSendPolicy: normalizeComposerQueuedSendPolicy(o.composerQueuedSendPolicy, DEFAULT_SETTINGS.composerQueuedSendPolicy),
    parallelQueueMode: normalizeParallelQueueMode(o.parallelQueueMode, DEFAULT_SETTINGS.parallelQueueMode),
    resumeRunsAfterReconnect: bool(o.resumeRunsAfterReconnect, DEFAULT_SETTINGS.resumeRunsAfterReconnect),
    planApproveAutoExecute: bool(o.planApproveAutoExecute, DEFAULT_SETTINGS.planApproveAutoExecute),
    livePolicySwitch: bool(o.livePolicySwitch, DEFAULT_SETTINGS.livePolicySwitch),
    conversationUsageSummary: normalizeConversationUsageSummary(o.conversationUsageSummary, DEFAULT_SETTINGS.conversationUsageSummary),
    conversationRenderMode: normalizeConversationRenderMode(
      o.conversationRenderMode,
      DEFAULT_SETTINGS.conversationRenderMode,
    ),
    approvalDockStyle: parseApprovalDockStyle(o.approvalDockStyle),
    // 兼容 2026-10-03 短暂存在过的合并开关 showMemoryCompactRows：新键缺省时回退旧值。
    showMemoryRows: bool(
      o.showMemoryRows,
      typeof o.showMemoryCompactRows === "boolean" ? o.showMemoryCompactRows : DEFAULT_SETTINGS.showMemoryRows,
    ),
    conversationLazyHistory: bool(o.conversationLazyHistory, DEFAULT_SETTINGS.conversationLazyHistory),
    conversationImmediateTurns: clampInt(
      o.conversationImmediateTurns,
      DEFAULT_SETTINGS.conversationImmediateTurns,
      1,
      8,
    ),
    processDefaultCollapsed: bool(o.processDefaultCollapsed, DEFAULT_SETTINGS.processDefaultCollapsed),
    processKeepRecentTurns: clampInt(
      o.processKeepRecentTurns,
      DEFAULT_SETTINGS.processKeepRecentTurns,
      0,
      50,
    ),
    showCompactRows: bool(
      o.showCompactRows,
      typeof o.showMemoryCompactRows === "boolean" ? o.showMemoryCompactRows : DEFAULT_SETTINGS.showCompactRows,
    ),
    showRunStatusBar: bool(o.showRunStatusBar, DEFAULT_SETTINGS.showRunStatusBar),
    monthlyBudgetEnabled: bool(o.monthlyBudgetEnabled, DEFAULT_SETTINGS.monthlyBudgetEnabled),
    monthlyBudgetUsd: clampInt(o.monthlyBudgetUsd, DEFAULT_SETTINGS.monthlyBudgetUsd, 1, 10_000),
    networkConfirm: bool(o.networkConfirm, DEFAULT_SETTINGS.networkConfirm),
    networkAllowDomains: parseAllowDomains(o.networkAllowDomains),
    // 规则列表三态：数组 = 已接管；缺失 = 尚未接管（不要把 ?? []，那等于宣称「已接管且为空」，
    // 首次保存就会抹掉用户手写在 config.toml 里的规则）。
    allowRules: parseRuleList(o.allowRules),
    denyRules: parseRuleList(o.denyRules),
    shellIsolation: parseShellIsolation(o.shellIsolation),
    auditLog: bool(o.auditLog, DEFAULT_SETTINGS.auditLog),
    stateKeepDays: clampInt(o.stateKeepDays, DEFAULT_SETTINGS.stateKeepDays, 0, 3650),
    todosHint: parseTodosHintMode(o.todosHint),
    todosMinSteps: clampInt(o.todosMinSteps, DEFAULT_SETTINGS.todosMinSteps, 2, 10),
    security: normalizeSecuritySection(o.security),
  };
}

const SHELL_ISOLATIONS: readonly ShellIsolation[] = [
  "platform",
  "linux_bwrap",
  "windows_job",
  "docker_exec",
  "none",
];

/** 未知取值回落到 `platform`——猜一个具体后端会在用户没选过的平台上加错隔离。 */
function parseShellIsolation(raw: unknown): ShellIsolation {
  return typeof raw === "string" && (SHELL_ISOLATIONS as readonly string[]).includes(raw)
    ? (raw as ShellIsolation)
    : DEFAULT_SETTINGS.shellIsolation;
}

const TODOS_HINT_MODES: readonly TodosHintMode[] = ["off", "auto", "always"];

/** 未知取值回落到 `stack`：老配置文件没有这个键，默认就是现状外观。 */
function parseApprovalDockStyle(raw: unknown): ApprovalDockStyle {
  return typeof raw === "string" && (APPROVAL_DOCK_STYLES as readonly string[]).includes(raw)
    ? (raw as ApprovalDockStyle)
    : DEFAULT_SETTINGS.approvalDockStyle;
}

/** 未知取值回落到 `auto`：宁可多一次清单提示，也别把用户的手写配置读成「全关」。 */
function parseTodosHintMode(raw: unknown): TodosHintMode {
  return typeof raw === "string" && (TODOS_HINT_MODES as readonly string[]).includes(raw)
    ? (raw as TodosHintMode)
    : DEFAULT_SETTINGS.todosHint;
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function parseDisabledDaemonProfiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (name !== "") out.push(name);
  }
  return out;
}

/**
 * 放行 / 拒绝规则列表：`undefined` 原样穿透（= 尚未接管 `[permissions].allow/deny`）。
 *
 * 归一化交给 `normalizeRuleInput`（与 daemon 的 `rules::normalize_input` 对齐），
 * 这里只做「是不是数组、元素是不是字符串」这一层，避免非法值让 daemon 拒绝启动。
 */
function parseRuleList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (s === "" || /[\r\n\0]/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** 白名单条目在读取时归一化；非法条目丢弃（写入侧有独立校验，这里兜底避免 daemon 启动失败）。 */
function parseAllowDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    // 延迟 import 会造成循环依赖，这里内联最小校验：裸域或前导 `*.`
    const d = item.trim().toLowerCase().replace(/^https?:\/\//, "");
    if (d === "" || /[/?#:\s]/.test(d)) continue;
    if (d.includes("*") && !d.startsWith("*.")) continue;
    out.push(d.replace(/\.+$/, ""));
  }
  return out;
}

/** 受保护路径追加项：去重、去掉非法条目，保持用户输入顺序。 */
function parseProtectedExtra(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const p = normalizeProtectedPath(item);
    if (p === null || out.includes(p)) continue;
    out.push(p);
  }
  return out;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function cloneSecuritySection(s: SecuritySectionPolicy): SecuritySectionPolicy {
  return {
    protectReads: s.protectReads,
    gates: { ...s.gates },
    protectedExtra: [...s.protectedExtra],
    deleteBudget: { ...s.deleteBudget },
    supplyChain: { ...s.supplyChain },
    systemOps: { ...s.systemOps },
    egress: { ...s.egress },
    fileScope: s.fileScope,
    autoEdit: s.autoEdit,
    trashFirst: s.trashFirst,
    networkTools: s.networkTools,
    mcpGrant: s.mcpGrant,
    trustMcpReadonly: s.trustMcpReadonly,
    extSource: s.extSource,
    auditKeepDays: s.auditKeepDays,
  };
}

function normalizeSecuritySection(raw: unknown): SecuritySectionPolicy {
  const d = DEFAULT_SECURITY_SECTION;
  if (raw === null || typeof raw !== "object") return cloneSecuritySection(d);
  const o = raw as Record<string, unknown>;
  const g = asRecord(o.gates);
  const b = asRecord(o.deleteBudget);
  const sc = asRecord(o.supplyChain);
  const so = asRecord(o.systemOps);
  const eg = asRecord(o.egress);
  const enforcement = b.enforcement;
  return {
    protectReads: bool(o.protectReads, d.protectReads),
    gates: {
      hardDeny: bool(g.hardDeny, d.gates.hardDeny),
      selfProtect: bool(g.selfProtect, d.gates.selfProtect),
      protectedPaths: bool(g.protectedPaths, d.gates.protectedPaths),
      supplyChain: bool(g.supplyChain, d.gates.supplyChain),
      systemOps: bool(g.systemOps, d.gates.systemOps),
      egress: bool(g.egress, d.gates.egress),
      deleteBudget: bool(g.deleteBudget, d.gates.deleteBudget),
    },
    protectedExtra: parseProtectedExtra(o.protectedExtra),
    deleteBudget: {
      maxFilesPerRun: clampInt(b.maxFilesPerRun, d.deleteBudget.maxFilesPerRun, 0, 10_000),
      enforcement:
        enforcement === "deny" || enforcement === "allow" ? enforcement : d.deleteBudget.enforcement,
    },
    supplyChain: {
      netScript: bool(sc.netScript, d.supplyChain.netScript),
      pkgScript: bool(sc.pkgScript, d.supplyChain.pkgScript),
      gitHook: bool(sc.gitHook, d.supplyChain.gitHook),
      cronTask: bool(sc.cronTask, d.supplyChain.cronTask),
      autoStart: bool(sc.autoStart, d.supplyChain.autoStart),
    },
    systemOps: {
      privilege: bool(so.privilege, d.systemOps.privilege),
      sysPkg: bool(so.sysPkg, d.systemOps.sysPkg),
      envVar: bool(so.envVar, d.systemOps.envVar),
    },
    egress: {
      outboundConfirm: bool(eg.outboundConfirm, d.egress.outboundConfirm),
    },
    fileScope:
      o.fileScope === "read_only" || o.fileScope === "unrestricted" ? o.fileScope : d.fileScope,
    autoEdit: bool(o.autoEdit, d.autoEdit),
    trashFirst: bool(o.trashFirst, d.trashFirst),
    networkTools: bool(o.networkTools, d.networkTools),
    mcpGrant: bool(o.mcpGrant, d.mcpGrant),
    trustMcpReadonly: bool(o.trustMcpReadonly, d.trustMcpReadonly),
    extSource: o.extSource === "signed" || o.extSource === "all" ? o.extSource : d.extSource,
    auditKeepDays: clampInt(o.auditKeepDays, d.auditKeepDays, 0, 3650),
  };
}

/** 逐字段比较；`protectedExtra` 用字符串数组比较（用户可增删，顺序有意义）。 */
function securitySectionEqual(a: SecuritySectionPolicy, b: SecuritySectionPolicy): boolean {
  return (
    a.protectReads === b.protectReads &&
    a.gates.hardDeny === b.gates.hardDeny &&
    a.gates.selfProtect === b.gates.selfProtect &&
    a.gates.protectedPaths === b.gates.protectedPaths &&
    a.gates.supplyChain === b.gates.supplyChain &&
    a.gates.systemOps === b.gates.systemOps &&
    a.gates.egress === b.gates.egress &&
    a.gates.deleteBudget === b.gates.deleteBudget &&
    a.deleteBudget.maxFilesPerRun === b.deleteBudget.maxFilesPerRun &&
    a.deleteBudget.enforcement === b.deleteBudget.enforcement &&
    a.supplyChain.netScript === b.supplyChain.netScript &&
    a.supplyChain.pkgScript === b.supplyChain.pkgScript &&
    a.supplyChain.gitHook === b.supplyChain.gitHook &&
    a.supplyChain.cronTask === b.supplyChain.cronTask &&
    a.supplyChain.autoStart === b.supplyChain.autoStart &&
    a.systemOps.privilege === b.systemOps.privilege &&
    a.systemOps.sysPkg === b.systemOps.sysPkg &&
    a.systemOps.envVar === b.systemOps.envVar &&
    a.egress.outboundConfirm === b.egress.outboundConfirm &&
    a.fileScope === b.fileScope &&
    a.autoEdit === b.autoEdit &&
    a.trashFirst === b.trashFirst &&
    a.networkTools === b.networkTools &&
    a.mcpGrant === b.mcpGrant &&
    a.trustMcpReadonly === b.trustMcpReadonly &&
    a.extSource === b.extSource &&
    a.auditKeepDays === b.auditKeepDays &&
    stringArrayEqual(a.protectedExtra, b.protectedExtra)
  );
}

/** No-op: Desktop no longer writes model fields from the client. */
export function syncLegacyModelFields(_models: readonly UserModelEntry[]): Pick<DesktopSettings, "provider" | "modelId" | "baseUrl" | "presets"> {
  return { provider: "", modelId: "", baseUrl: "", presets: [] };
}

export function toModelSettings(s: DesktopSettings): ModelSettings {
  const accounts = ensureModelAccounts(s.models, s.modelAccounts ?? []);
  return {
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [],
    userModels: s.models.map((m) => {
      const account = accounts.find((a) => a.id === entryAccountId(m));
      const label = account ? accountLabel(account, accounts) : "";
      return {
        id: m.id,
        presetId: m.presetId,
        modelId: m.modelId,
        baseUrl: m.baseUrl,
        enabled: m.enabled,
        label: displayLabelForEntry(m),
        // 分组头要用账号名（同名厂商多账号时才能区分），并让 Code 回写时不把条目归错账号。
        accountId: entryAccountId(m),
        ...(label === "" ? {} : { accountLabel: label }),
      };
    }),
    disabledDaemonProfiles: s.disabledDaemonProfiles,
  };
}

/** Effective theme given the preference and the OS colour scheme. */
/** Composer keyboard / multitask prefs passed from desktop settings into the shared UI. */
export function composerUiFromSettings(s: DesktopSettings): {
  composerEnterWithCtrl: boolean;
  composerBusyPolicy: ComposerBusyPolicy;
  composerQueuedSendPolicy: ComposerQueuedSendPolicy;
  parallelQueueMode: ParallelQueueMode;
} {
  return {
    composerEnterWithCtrl: s.composerCtrlEnterSend,
    composerBusyPolicy: s.composerBusyPolicy,
    composerQueuedSendPolicy: s.composerQueuedSendPolicy,
    parallelQueueMode: s.parallelQueueMode,
  };
}

export function chatUiFromSettings(s: DesktopSettings): {
  conversationUsageSummary: ConversationUsageSummary;
  conversationRenderMode: ConversationRenderMode;
  showMemoryRows: boolean;
  showCompactRows: boolean;
  showRunStatusBar: boolean;
  lazyHistoryRuns: boolean;
  processDefaultCollapsed: boolean;
  processKeepRecentTurns: number;
} {
  return {
    conversationUsageSummary: s.conversationUsageSummary,
    conversationRenderMode: s.conversationRenderMode,
    showMemoryRows: s.showMemoryRows,
    showCompactRows: s.showCompactRows,
    showRunStatusBar: s.showRunStatusBar,
    lazyHistoryRuns: s.conversationLazyHistory,
    processDefaultCollapsed: s.processDefaultCollapsed,
    processKeepRecentTurns: s.processKeepRecentTurns,
  };
}

/** Descriptor placed in `{dataRoot}/desktop-ui-prefs.json` — the switches Laji Code's chat panel reads. */
export function uiPrefsFromSettings(s: DesktopSettings): DesktopUiPrefs {
  return {
    showMemoryRows: s.showMemoryRows,
    showCompactRows: s.showCompactRows,
    showRunStatusBar: s.showRunStatusBar,
    conversationUsageSummary: s.conversationUsageSummary,
    conversationRenderMode: s.conversationRenderMode,
    conversationLazyHistory: s.conversationLazyHistory,
    conversationImmediateTurns: s.conversationImmediateTurns,
    processDefaultCollapsed: s.processDefaultCollapsed,
    processKeepRecentTurns: s.processKeepRecentTurns,
    showTurnNav: s.showTurnNav,
    composerEnterWithCtrl: s.composerCtrlEnterSend,
    composerBusyPolicy: s.composerBusyPolicy,
    composerQueuedSendPolicy: s.composerQueuedSendPolicy,
    parallelQueueMode: s.parallelQueueMode,
    planApproveAutoExecute: s.planApproveAutoExecute,
  };
}

export function resolveTheme(pref: ThemePreference, systemDark: boolean): "light" | "dark" {
  if (pref === "system") return systemDark ? "dark" : "light";
  return pref;
}

function userModelsEqual(a: readonly UserModelEntry[], b: readonly UserModelEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.presetId !== y.presetId ||
      x.modelId !== y.modelId ||
      x.name !== y.name ||
      x.baseUrl !== y.baseUrl ||
      x.enabled !== y.enabled
    ) {
      return false;
    }
  }
  return true;
}

function stringArrayEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Whether saving `next` must restart engine (binary path change only).
 * Model / MCP / key changes use `ReloadLocalConfig` instead.
 */
export function settingsRequireDaemonPathRestart(prev: DesktopSettings, next: DesktopSettings): boolean {
  return prev.daemonPath !== next.daemonPath;
}

/** Subagent limits live in `config.toml` `[runtime]`; context budgets in `[context]`. Hot reload does not reread either table. */
export function settingsRequireRuntimeRestart(prev: DesktopSettings, next: DesktopSettings): boolean {  return (
    prev.subagentMaxTurns !== next.subagentMaxTurns ||
    prev.subagentMaxToolCalls !== next.subagentMaxToolCalls ||
    prev.subagentMaxWallSeconds !== next.subagentMaxWallSeconds ||
    prev.subagentMaxOutputTokens !== next.subagentMaxOutputTokens ||
    prev.maxSubagentDepth !== next.maxSubagentDepth ||
    prev.maxDetachedSubagentsPerParent !== next.maxDetachedSubagentsPerParent ||
    prev.compactPressurePct !== next.compactPressurePct ||
    prev.compactKeepRecentTurns !== next.compactKeepRecentTurns ||
    prev.toolResultInlineMaxBytes !== next.toolResultInlineMaxBytes ||
    prev.toolResultSpillPreviewBytes !== next.toolResultSpillPreviewBytes ||
    prev.readPageMaxChars !== next.readPageMaxChars ||
    prev.memoryInductionEnabled !== next.memoryInductionEnabled ||
    prev.memoryInductionMinSessions !== next.memoryInductionMinSessions ||
    prev.memoryInductionIntervalHours !== next.memoryInductionIntervalHours
  );
}

/**
 * Whether saving `next` must sync model profiles and hot-reload the daemon config.
 * Appearance-only fields (theme, locale, tray, tab completion, etc.) return false.
 */
export function settingsRequireDaemonConfigReload(prev: DesktopSettings, next: DesktopSettings): boolean {
  if (!userModelsEqual(prev.models, next.models)) return true;
  // 「auto 指向」只改 `[model.routing.by_approval_mode]`，走同一趟 sync + 热重载。
  if (!stringArrayEqual(prev.disabledDaemonProfiles, next.disabledDaemonProfiles)) return true;
  if (prev.networkConfirm !== next.networkConfirm) return true;
  if (!stringArrayEqual(prev.networkAllowDomains, next.networkAllowDomains)) return true;
  if (!stringArrayEqual(prev.allowRules ?? [], next.allowRules ?? [])) return true;
  if ((prev.allowRules === undefined) !== (next.allowRules === undefined)) return true;
  if (!stringArrayEqual(prev.denyRules ?? [], next.denyRules ?? [])) return true;
  if ((prev.denyRules === undefined) !== (next.denyRules === undefined)) return true;
  if (prev.shellIsolation !== next.shellIsolation) return true;
  if (prev.auditLog !== next.auditLog) return true;
  if (prev.stateKeepDays !== next.stateKeepDays) return true;
  // `[hints]` 走 `set_hints` 热替换（与 `[runtime]` 同路），所以只需一次重载，不必重启 daemon。
  if (prev.todosHint !== next.todosHint) return true;
  if (prev.todosMinSteps !== next.todosMinSteps) return true;
  if (!securitySectionEqual(prev.security, next.security)) return true;
  return false;
}

/** @deprecated Use settingsRequireDaemonPathRestart or settingsRequireDaemonConfigReload. */
export function settingsRequireDaemonRestart(prev: DesktopSettings, next: DesktopSettings): boolean {
  return settingsRequireDaemonPathRestart(prev, next) || settingsRequireDaemonConfigReload(prev, next);
}

/**
 * Host-independent fields that cross to Laji Code (`docs/design/settings-sync.md`).
 *
 * Everything absent here stays host-local on purpose: window chrome, editor-only keys,
 * `theme` (own one-way bridge), model management (`config.toml`) and session state.
 */
export function sharedSettingsFromSettings(s: DesktopSettings): SharedSettings {
  return {
    locale: s.locale,
    telemetry: s.telemetry,
    computerUseMaxRounds: s.computerUseMaxRounds,
    computerUseTimeoutSecs: s.computerUseTimeoutSecs,
    computerUseCalibrate: s.computerUseCalibrate,
    computerUsePlannerProfile: s.computerUsePlannerProfile,
    computerUseDecideProfile: s.computerUseDecideProfile,
    computerUseGroundProfile: s.computerUseGroundProfile,
    maxWallSeconds: s.maxWallSeconds,
    maxToolCalls: s.maxToolCalls,
    maxOutputTokens: s.maxOutputTokens,
    resumeRunsAfterReconnect: s.resumeRunsAfterReconnect,
    toolResultInlineMaxBytes: s.toolResultInlineMaxBytes,
    toolResultSpillPreviewBytes: s.toolResultSpillPreviewBytes,
    readPageMaxChars: s.readPageMaxChars,
    memoryInductionEnabled: s.memoryInductionEnabled,
    memoryInductionMinSessions: s.memoryInductionMinSessions,
    memoryInductionIntervalHours: s.memoryInductionIntervalHours,
    monthlyBudgetEnabled: s.monthlyBudgetEnabled,
    monthlyBudgetUsd: s.monthlyBudgetUsd,
    composerHidden: s.composerHidden,
  };
}

/**
 * Overlay the shared document on a local settings object. Keys the document omits keep the
 * caller's value, so a Code build that never writes a field cannot blank it out here.
 */
export function applySharedSettingsToSettings(
  settings: DesktopSettings,
  doc: SharedSettingsDocument | null,
): DesktopSettings {
  if (!doc) return settings;
  const patch: Record<string, unknown> = {};
  for (const key of SHARED_SETTINGS_KEYS) {
    const value = doc.values[key];
    if (value !== undefined) patch[key] = value;
  }
  return normalizeSettings({ ...settings, ...patch });
}
