import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MarkdownFileLinksContext } from "@laji/markdown-render";

import type { ParallelQueueItem, PlanChoice, SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, ModelOption, PlanItem, QuestionsItem, RunView, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import type { UiMemoryPolicy, UiSandboxScope } from "@laji/client-core/shared/run-policy";
import { DAEMON_DEFAULT_MODEL_ID, AUTO_MODEL_ID } from "@laji/client-core/shared/model";
import { composePrompt, composeReferenceFolders, extractMentionPaths, mentionAtCursor, partitionAttachmentPaths, stripAttachmentMentions, stripMentions } from "@laji/client-core/shared/prompt";
import {
  composerBusyBehavior,
  composerSessionWentIdle,
  nextQueuedForSession,
  queuePreviewText,
  readComposerQueue,
  shiftComposerQueue,
  useComposerQueue,
  type QueuedComposerPayload,
} from "../composer-queue";
import {
  claimPickedFile,
  claimPrefillPrompt,
  readComposerAttachments,
  readComposerDraft,
  workspaceDraftScope,
  writeComposerAttachments,
  writeComposerDraft,
} from "../composer-drafts";
import { useComposerFolders } from "../composer-folders";
import {
  clearFileComments,
  formatCommentSnippet,
  formatFileCommentsPrompt,
  formatLineRange,
  removeFileComment,
  useFileComments,
} from "../file-comments";
import {
  clearQuotes,
  formatQuotesPrompt,
  locateQuoteInConversation,
  registerQuoteSendHandler,
  removeQuote,
  updateQuoteComment,
  useQuotes,
} from "../quote-selection";
import { selectionRange } from "../format";
import { blobFromUrl } from "../image-actions";
import { useT } from "../i18n";
import { buildAttachmentClipboard, dataTransferFilePaths, dataTransferFiles, dataTransferFilesSettled, dataTransferHasFiles, defaultPasteName, htmlDataImageUrls, htmlToPlainText, imageDataUrlFromElement, pastedWorkspaceAttachmentPaths, readAttachmentClipboard, stripImageAltLines, workspaceAttachmentPath } from "../paste-attach";
import type { PickedFile } from "../state";
import { useMentionSearch, useMentionSelection } from "../useMentionSearch";
import { ComposerActivityPills } from "./ComposerActivityPills";
import {
  ComposerAddMenu,
  type ComposerAddPanel,
  type ComposerConnectorOption,
  type ComposerSkillOption,
} from "./ComposerAddMenu";
import type { ComposerExpertOption } from "@laji/client-core/shared/model";
import type { ComposerExpertMarketOption } from "./ComposerExpertsFlyout";
import { ComposerAttachments } from "./ComposerAttachments";
import { ComposerToolCounts } from "./ComposerToolStrip";
import type { ComposerToolKind } from "./ComposerToolMenu";
import { ComposerSandboxToggles } from "./ComposerSandboxToggles";
import { ComposerMemoryToggle, type MemoryPreviewEntry } from "./ComposerMemoryToggle";
import { useComposerHidden } from "./composerPrefs";
import { ComposerTaskHub } from "./ComposerTaskHub";
import { MentionPicker } from "./MentionPicker";
import { ComposerPicker } from "./ComposerPicker";
import { liveTaskHubRuns, shouldShowTaskHub } from "../task-hub";
import { Icon } from "./Icon";
import { PlanCard, type OpenPlanPayload } from "./PlanCard";
import { QuestionsCard, type QuestionsChoice } from "./QuestionsCard";
import { ComposerModePicker } from "./ComposerModePicker";
import { suggestPlanMode } from "../shared/plan-hint";

const EMPTY_REFERENCE_DIRS: readonly string[] = [];
/** 按会话记录「在本会话内主动框选过」的选区，避免跨会话切换时把上个会话/背景编辑器的选区带进来。 */
const activeSelectionByScope = new Map<string, string>();
const baselineSelectionByScope = new Map<string, string>();

interface Props {
  mode: UiMode;
  sandboxScope: UiSandboxScope;
  toolSurface: UiToolSurface;
  modelId: string;
  models: ModelOption[];
  editor: EditorContext;
  parentRunId: string | null;
  disabled: boolean;
  connected: boolean;
  /** When not connected, distinguishes cold start / reconnect from a hard offline state. */
  connectionStatus?: "connected" | "connecting" | "starting" | "disconnected" | null;
  picking: boolean;
  pickedFile: PickedFile | null;
  promptSeed?: { id: number; text: string; mediaPaths?: string[]; attachmentPaths?: string[] } | null;
  /**
   * 外部预填（桌宠 deep link 等）：只写输入框、不自动发送。与 `promptSeed` 分开，
   * 因为两边的 id 序列不同（seed 用时间戳，这里用单调序号），混用会互相把对方领掉。
   */
  prefill?: { id: number; text: string } | null;
  /** When this key changes, workspace-bound skills/connectors are re-applied to the composer. */
  toolDefaultsKey?: string | null;
  defaultSkills?: string[];
  defaultConnectors?: string[];
  defaultExperts?: string[];
  /** Persist composer skill/connector/expert picks to workspace session (sidebar + follow-up turns). */
  onToolDefaultsChange?(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  experts?: ComposerExpertOption[];
  marketExperts?: ComposerExpertMarketOption[];
  activeRunId?: string | null;
  /**
   * Root run of the session on screen. One composer serves every session, so the
   * follow-up queue must be tagged with it; otherwise entries typed in one task
   * are shown, flushed and multitasked into another.
   */
  sessionId?: string | null;
  /**
   * 空草稿的暂存作用域（宿主通常传 `workspaceDraftScope(工作区根)`）。空草稿没有
   * session 可挂，只按全局的 `__new-session__` 分桶会把一个工作区暂存的文本与附件
   * 带到另一个工作区 —— 附件存的是工作区相对路径，换个工作区就解析不到文件。
   * 缺省沿用 `sessionId`，已有会话的行为不变。
   */
  draftScope?: string | null;
  /** Workspace containing the staged attachment paths. */
  workspaceRoot?: string | null;
  reviewCount?: number;
  workingCount?: number;
  runningRuns?: RunView[];
  mainRunId?: string | null;
  /** Parallel tasks held in the main-process queue (concurrency cap reached). */
  parallelQueue?: ParallelQueueItem[];
  /**
   * 并行任务排队归属（见 docs/design/parallel-queue-client-side.md）：
   * `client-queue` = 排队期不落 run（默认）；`daemon-held` = 旧语义。
   */
  parallelQueueMode?: "client-queue" | "daemon-held";
  onOpenTaskDetail?(runId: string): void;
  onParallelQueueStart?(id: string): void;
  onParallelQueueRemove?(id: string): void;
  onParallelQueueUpdate?(id: string, prompt: string): void;
  /**
   * 发送。返回 `false`（或 resolve `false`）= 被发送前门控拦下、本次**未发出**：Composer 保留
   * 输入框文本与附件。返回 `void` 的宿主视作 true，行为不变。
   */
  onSend(text: string, mode: UiMode, modelId: string, options: SendOptions): void | boolean | Promise<boolean>;
  onModeChange(mode: UiMode): void;
  onSandboxScopeChange(scope: UiSandboxScope): void;
  /**
   * 沙箱档位菜单里的「可写目录」列表（含 mode）。未传 = 宿主没有登记表，整块不渲染。
   */
  sandboxScopes?: ReadonlyArray<{ path: string; mode: "read" | "write" }>;
  onAddSandboxScope?(): void;
  onSetSandboxScopeMode?(path: string, mode: "read" | "write"): void;
  onRemoveSandboxScope?(path: string): void;
  /** 记忆档位（可选；未接线的宿主不渲染该控件）。 */
  memoryPolicy?: UiMemoryPolicy;
  onMemoryPolicyChange?(policy: UiMemoryPolicy): void;
  /** 「将注入」角标与预览（缺省只有三档菜单）。 */
  memoryCount?: number | null;
  memoryPreview?: MemoryPreviewEntry[];
  memoryMoreText?: string;
  onToolSurfaceChange(surface: UiToolSurface): void;
  onModelChange(modelId: string): void;
  /** Per-model thinking effort (budget tokens, 0 = follow global), keyed by model option id. */
  modelEfforts?: Record<string, number>;
  onModelEffortChange?(modelId: string, budget: number): void;
  /** Global thinking effort (budget tokens) inherited by models without a per-model override. */
  globalEffort?: number;
  onGlobalEffortChange?(budget: number): void;
  /** Per-model context window (tokens, 0 = follow profile config). */
  modelContexts?: Record<string, number>;
  onModelContextChange?(modelId: string, tokens: number): void;
  onPickFile(): void;
  onPasteAttach?: (
    files: File[],
    origin?: "paste" | "drop",
    extraPaths?: string[],
  ) => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
  /** 拖进来的文件夹：宿主先记账，由这里的卡片问一句「引用」还是「开成工作区」。 */
  folderPrompt?: readonly string[] | null;
  onResolveFolders?: (dirs: readonly string[], intent: "reference" | "workspace") => void;
  /** 右上角 ×：既不当引用也不切工作区，这批目录就丢掉。 */
  onDismissFolders?: () => void;
  /** 已登记的只读引用目录（绝对路径）。它们不进附件列表，因此不会被拼成 `@path`。 */
  referenceDirs?: readonly string[];
  onRemoveReferenceDir?: (dir: string) => void;
  /** 点引用 chip → 在文件管理器里定位该目录（宿主未接时 chip 是纯展示）。 */
  onRevealReferenceDir?: (dir: string) => void;
  onOpenAttachment?: (path: string, line?: number, endLine?: number) => void;
  loadAttachmentPreview?: (path: string) => Promise<string | null>;
  onManageSkills?: () => void;
  onUploadSkill?: () => void;
  onManageConnectors?: () => void;
  onInstallExpert?: (id: string) => void;
  onUploadExpert?: () => void;
  onManageExperts?: () => void;
  onOpenSkillDetail?: (name: string) => void;
  onOpenConnectorDetail?: (name: string) => void;
  onOpenExpertDetail?: (id: string) => void;
  onCancelRun?: (runId: string) => void;
  onNewSession(): void;
  onOpenSettings(): void;
  /** Memory popover "manage in settings" target; falls back to onOpenSettings. */
  onOpenMemorySettings?: () => void;
  /** Active clarification card; rendered above the input (pending only). */
  pendingQuestion?: { runId: string; item: QuestionsItem } | null;
  onDecideQuestions?(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
  /** Active plan card; rendered above the input (pending only). */
  pendingPlan?: { runId: string; plan: PlanItem } | null;
  planExecuteAfterApprove?: boolean;
  onDecidePlan?(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  /** When true, Ctrl+Enter sends and Enter inserts a newline. */
  composerEnterWithCtrl?: boolean;
  /** While a run is active: queue follow-ups or start a parallel branch. */
  composerBusyPolicy?: "queue" | "parallel";
  /** When queueing: interrupt the live run when a queued message is sent manually. */
  composerQueuedSendPolicy?: "interrupt" | "wait";
}

const MAX_ROWS = 10;
/** 目录 chip / 卡片上显示的名字：取最后一段，兼容 Windows 与 POSIX 分隔符。 */
function dirLabel(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

/** 生效目录行的显示名：保留末尾两级并前缀省略号，和沙箱面板里的写法一致。 */
function scopeLabel(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return dir;
  return `…/${parts.slice(-2).join("/")}`;
}
const FALLBACK_LINE_HEIGHT_PX = 18;
const TEXTAREA_VERTICAL_PADDING_PX = 12;

/**
 * 拖放时由最后挂载且可见的输入框接管，否则同一页面上的多个 Composer 会把同一批文件
 * 重复附加。
 */
const dropOwners: object[] = [];

export function Composer({
  mode,
  sandboxScope: sandboxScopeProp,
  toolSurface,
  modelId,
  models,
  editor,
  disabled,
  connected,
  connectionStatus = null,
  picking,
  pickedFile,
  promptSeed,
  prefill,
  toolDefaultsKey = null,
  defaultSkills = [],
  defaultConnectors = [],
  defaultExperts = [],
  onToolDefaultsChange,
  skills = [],
  connectors = [],
  experts = [],
  marketExperts = [],
  activeRunId = null,
  sessionId = null,
  draftScope,
  workspaceRoot,
  reviewCount = 0,
  workingCount = 0,
  runningRuns = [],
  mainRunId = null,
  parallelQueue = [],
  parallelQueueMode = "client-queue",
  onOpenTaskDetail,
  onParallelQueueStart,
  onParallelQueueRemove,
  onParallelQueueUpdate,
  onSend,
  onModeChange,
  onSandboxScopeChange,
  sandboxScopes: sandboxScopesProp,
  onAddSandboxScope: onAddSandboxScopeProp,
  onSetSandboxScopeMode: onSetSandboxScopeModeProp,
  onRemoveSandboxScope: onRemoveSandboxScopeProp,
  onRevealReferenceDir: onRevealReferenceDirProp,
  memoryPolicy,
  onMemoryPolicyChange,
  memoryCount,
  memoryPreview,
  memoryMoreText,
  onModelChange,
  modelEfforts,
  onModelEffortChange,
  globalEffort,
  onGlobalEffortChange,
  modelContexts,
  onModelContextChange,
  onPickFile,
  onPasteAttach,
  onPasteAttachError,
  folderPrompt: folderPromptProp = null,
  onResolveFolders: onResolveFoldersProp,
  onDismissFolders,
  referenceDirs: referenceDirsProp,
  onOpenAttachment,
  loadAttachmentPreview,
  onManageSkills,
  onUploadSkill,
  onManageConnectors,
  onInstallExpert,
  onUploadExpert,
  onManageExperts,
  onOpenSkillDetail,
  onOpenConnectorDetail,
  onOpenExpertDetail,
  onCancelRun,
  onOpenSettings,
  onOpenMemorySettings,
  pendingQuestion = null,
  onDecideQuestions,
  pendingPlan = null,
  planExecuteAfterApprove = false,
  onDecidePlan,
  onOpenPlan,
  composerEnterWithCtrl = false,
  composerBusyPolicy = "queue",
  composerQueuedSendPolicy = "interrupt",
}: Props) {
  /**
   * 目录询问这组回调走 context 注入（见 `composer-folders.tsx`）：会话页有好几套实现，
   * 一路 prop 下去每次加皮肤都会漏一个，卡片就永远不弹。prop 优先，宿主可以继续用 props。
   */
  const folderCtx = useComposerFolders();
  const fileComments = useFileComments();
  const quotes = useQuotes();
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [quotesOpen, setQuotesOpen] = useState(false);
  const [refsOpen, setRefsOpen] = useState(false);
  /**
   * 三枚 chip 的弹层共用一个容器：指针落到整行以外就全部收起。
   * 只在有弹层开着时挂监听，平时不占一个常驻的全局 mousedown。
   */
  const ctxRowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!commentsOpen && !quotesOpen && !refsOpen) return;
    const onDown = (event: MouseEvent) => {
      if (ctxRowRef.current?.contains(event.target as Node)) return;
      setCommentsOpen(false);
      setQuotesOpen(false);
      setRefsOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [commentsOpen, quotesOpen, refsOpen]);
  /** 开一枚就收起另两枚，不叠层。 */
  const toggleCtxPanel = (which: "comments" | "quotes" | "refs") => {
    if (which !== "comments") setCommentsOpen(false);
    if (which !== "quotes") setQuotesOpen(false);
    if (which !== "refs") setRefsOpen(false);
    if (which === "comments") setCommentsOpen((v) => !v);
    if (which === "quotes") setQuotesOpen((v) => !v);
    if (which === "refs") setRefsOpen((v) => !v);
  };
  useEffect(() => {
    if (quotes.length === 0) setQuotesOpen(false);
  }, [quotes.length]);
  const groupedFileComments = useMemo(() => {
    const map = new Map<string, typeof fileComments[number][]>();
    for (const c of fileComments) {
      const list = map.get(c.path);
      if (list) list.push(c);
      else map.set(c.path, [c]);
    }
    return Array.from(map.entries());
  }, [fileComments]);
  useEffect(() => {
    if (fileComments.length === 0) setCommentsOpen(false);
  }, [fileComments.length]);
  /** 只有真正接了这次拖放的那个 Composer 弹卡片，同屏两个 Composer 不会各弹一张。 */
  const [foldersDroppedHere, setFoldersDroppedHere] = useState(false);
  const folderPrompt = folderPromptProp ?? (foldersDroppedHere ? (folderCtx?.pending ?? null) : null);
  const referenceDirs = referenceDirsProp ?? folderCtx?.referenceDirs ?? EMPTY_REFERENCE_DIRS;
  // 沙箱「可写目录」跟引用目录同一份登记表：宿主通过 props 或上下文注入，props 优先。
  const sandboxScopes = sandboxScopesProp ?? folderCtx?.referenceScopes;
  const onAddSandboxScope = onAddSandboxScopeProp ?? folderCtx?.addScope;
  const onSetSandboxScopeMode = onSetSandboxScopeModeProp ?? folderCtx?.setScopeMode;
  const onRemoveSandboxScope = onRemoveSandboxScopeProp ?? folderCtx?.removeScope;
  const onRevealReferenceDir = onRevealReferenceDirProp ?? folderCtx?.reveal;
  const onResolveFolders = onResolveFoldersProp ?? folderCtx?.resolve;
  const dismissFolders = onDismissFolders ?? folderCtx?.dismiss;
  useEffect(() => {
    if ((sandboxScopes?.length ?? 0) === 0) setRefsOpen(false);
  }, [sandboxScopes?.length]);
  useEffect(() => {
    if ((folderCtx?.pending.length ?? 0) > 0) return;
    setFoldersDroppedHere(false);
  }, [folderCtx?.pending]);
  const sandboxScope = sandboxScopeProp ?? "workspace";
  const t = useT();
  const hidden = useComposerHidden();
  /** 暂存桶名：宿主给了 `draftScope`（空草稿的工作区）就用它，否则用会话 id。 */
  const draftKey = draftScope ?? sessionId;
  /** Text draft per session — initialized from the module store so switching
   * session tabs (which unmounts this component) keeps the in-progress text. */
  const [text, setText] = useState(() => readComposerDraft(draftKey));
  const [cursor, setCursor] = useState(0);
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>(() => readComposerAttachments(draftKey));
  const checkFileLinks = useContext(MarkdownFileLinksContext);
  const currentWorkspace = useRef(workspaceRoot);
  currentWorkspace.current = workspaceRoot;
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>([]);
  const [selectedExperts, setSelectedExperts] = useState<string[]>([]);
  const [attachSelection, setAttachSelection] = useState(true);
  /** 被用户点 × 掉或切会话遗留的选区（`path:start-end`）：只在编辑器选区换成另一处时才重新露头。 */
  const [dismissedSelection, setDismissedSelection] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [planHintDismissed, setPlanHintDismissed] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addPanel, setAddPanel] = useState<ComposerAddPanel>("root");
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCursor = useRef<number | null>(null);
  /**
   * 落盘期间 `canEdit` 为 false，输入框会带上 `disabled`：浏览器在元素恢复可用的那一刻
   * 把焦点退回 body，而这期间任何 `focus()` 都是空转（元素还禁用着）。不把焦点还回来，
   * 粘贴完就直接回车是送不出去的，得先点一下输入框 —— 所以这里记下粘贴/拖拽前焦点本来
   * 在不在输入框上，等它重新可用后再还原。
   */
  const refocusAfterAttach = useRef(false);
  const appliedSeed = useRef<number>(0);
  /** Paste/drop 后即时缩略图（Object URL）；落盘后再走 loadAttachmentPreview。 */
  const blobPreviewRef = useRef<Map<string, string>>(new Map());
  const {
    queue,
    enqueue: pushQueue,
    enqueueFront: pushQueueFront,
    remove: removeQueue,
    update: updateQueue,
    sessionKey: queueKey,
  } = useComposerQueue(sessionId);

  /** 忙时行为的三档收敛：排队 / 立即发送并打断 / 并行任务。 */
  const busyBehavior = composerBusyBehavior(composerBusyPolicy, composerQueuedSendPolicy);

  const runActive = activeRunId !== null;
  const inputBlocked = disabled || pasteBusy;
  /** Draft entry stays enabled while the engine link is down (Cursor-style). */
  const canEdit = !inputBlocked;

  /** Keep the per-session draft in sync: every edit persists; when the
   * session tab changes, save the outgoing text and restore the incoming
   * session's draft (component may remount or just re-render with a new id).
   * Attachments follow the same lifecycle — staged images/file chips must
   * survive the unmount, otherwise they "disappear" while the text survives. */
  const draftKeyRef = useRef(draftKey);
  useEffect(() => {
    if (draftKeyRef.current === draftKey) {
      writeComposerDraft(draftKey, text);
      return;
    }
    writeComposerDraft(draftKeyRef.current, text);
    writeComposerAttachments(draftKeyRef.current, attachmentPaths);
    draftKeyRef.current = draftKey;
    setText(readComposerDraft(draftKey));
    setAttachmentPaths(readComposerAttachments(draftKey));
    setCursor(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attachmentPaths intentionally captured at switch time (outgoing session's staged list)
  }, [draftKey, text]);

  /** Persist staged attachments on every change so unmount keeps them. */
  useEffect(() => {
    writeComposerAttachments(draftKeyRef.current, attachmentPaths);
  }, [attachmentPaths]);

  const mention = mentionAtCursor(text, cursor);
  const mentionOpen = mention !== null;
  const { paths: mentionPaths, loading: mentionLoading, error: mentionError } = useMentionSearch(mentionOpen, mention?.query ?? "");
  const [mentionIndex, setMentionIndex] = useMentionSelection(mentionPaths.length, mention?.query ?? "", mentionOpen);

  const modelOptions = useMemo(
    () =>
      models.map((m) => {
        if (m.id === DAEMON_DEFAULT_MODEL_ID) {
          return {
            id: m.id,
            label: t("composer.model.daemonDefault"),
            hint: m.label,
            pickerSource: m.pickerSource,
            vendorId: m.vendorId,
            vendorLabel: m.vendorLabel,
          };
        }
        if (m.id === AUTO_MODEL_ID) {
          return {
            id: m.id,
            label: t("composer.model.auto"),
            hint: t("composer.model.autoHint"),
            pickerSource: m.pickerSource ?? "routing",
            vendorId: m.vendorId ?? "auto",
          };
        }
        return {
          id: m.id,
          label: m.label,
          hint: m.label,
          pickerSource: m.pickerSource,
          vendorId: m.vendorId,
          vendorLabel: m.vendorLabel,
          supportsReasoning: m.supportsReasoning,
          info: m.info,
        };
      }),
    [models, t],
  );

const [isExpanded, setIsExpanded] = useState(false);

  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const line = parseFloat(getComputedStyle(el).lineHeight) || FALLBACK_LINE_HEIGHT_PX;
    const viewportCap = typeof window !== "undefined" ? Math.round(window.innerHeight * 0.44) : line * MAX_ROWS + TEXTAREA_VERTICAL_PADDING_PX;
    const maxHeight = Math.max(200, Math.min(viewportCap, 420));
    const nextHeight = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
    const multiline = text.includes("\n") || el.scrollHeight > line * 2 + TEXTAREA_VERTICAL_PADDING_PX;
    setIsExpanded(multiline);
  }, [text]);
  useEffect(resize, [text, resize, selectedSkills.length, selectedConnectors.length]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => resize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [resize]);

  useEffect(() => {
    const el = ref.current;
    if (el && pendingCursor.current !== null) {
      el.setSelectionRange(pendingCursor.current, pendingCursor.current);
      pendingCursor.current = null;
      el.focus();
    }
  }, [text]);

  /** 打开/查看文件不产生任何芯片：芯片只能手动点，或由 `@path` 带入。 */
  useEffect(() => {
    setAttachSelection(false);
  }, [editor.path]);

  useEffect(() => {
    // 一次性事件：模块级领取，重新挂载的新实例不会再重复消费同一个选中位。
    if (!pickedFile || !claimPickedFile(pickedFile.id)) return;
    setAttachmentPaths((prev) => (prev.includes(pickedFile.path) ? prev : [...prev, pickedFile.path]));
    ref.current?.focus();
  }, [pickedFile]);

  const appliedToolDefaults = useRef<string | null>(null);
  useEffect(() => {
    if (!toolDefaultsKey) return;
    const sig = `${toolDefaultsKey}|${defaultSkills.join("\0")}|${defaultConnectors.join("\0")}|${defaultExperts.join("\0")}`;
    if (appliedToolDefaults.current === sig) return;
    appliedToolDefaults.current = sig;
    setSelectedSkills([...defaultSkills]);
    setSelectedConnectors([...defaultConnectors]);
    setSelectedExperts([...defaultExperts]);
  }, [toolDefaultsKey, defaultSkills, defaultConnectors, defaultExperts]);

  useEffect(() => {
    if (!promptSeed || promptSeed.id === appliedSeed.current) return;
    appliedSeed.current = promptSeed.id;
    const references = promptSeed.attachmentPaths ?? [];
    const body = stripAttachmentMentions(promptSeed.text, references);
    setAttachmentPaths([...new Set([...references, ...extractMentionPaths(body), ...(promptSeed.mediaPaths ?? [])])]);
    setText(stripMentions(body));
    ref.current?.focus();
  }, [promptSeed]);

  useEffect(() => {
    if (!prefill || !claimPrefillPrompt(prefill.id)) return;
    const paths = extractMentionPaths(prefill.text);
    setAttachmentPaths((prev) => {
      const next = [...prev];
      for (const p of paths) if (!next.includes(p)) next.push(p);
      return next;
    });
    setText(stripMentions(prefill.text));
    ref.current?.focus();
  }, [prefill]);

  // When the displayed session's run finishes, send its next queued follow-up.
  useEffect(() => {
    if (!composerSessionWentIdle(queueKey, runActive)) return;
    const next = nextQueuedForSession(readComposerQueue(), queueKey);
    if (!next) return;
    shiftComposerQueue(queueKey);
    // 队列里的下一条同样过发送前门控：被拦下（false）说明本次没发出，这一条已经出队，
    // 不把它放回去就等于在弹框期间把用户排的话吞了。
    void Promise.resolve(onSend(next.prompt, next.mode, next.modelId, next.options)).then((sent) => {
      if (sent !== false) return;
      pushQueue({
        prompt: next.prompt,
        mode: next.mode,
        modelId: next.modelId,
        options: next.options,
        preview: queuePreviewText(next.prompt),
        attachedPaths: next.attachedPaths,
      });
    });
  }, [runActive, queueKey, onSend, pushQueue]);

  const releaseBlobPreview = useCallback((path: string) => {
    const url = blobPreviewRef.current.get(path);
    if (!url) return;
    URL.revokeObjectURL(url);
    blobPreviewRef.current.delete(path);
  }, []);

  useEffect(
    () => () => {
      for (const url of blobPreviewRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      blobPreviewRef.current.clear();
    },
    [],
  );

  const resolveAttachmentPreview = useCallback(
    async (path: string): Promise<string | null> => {
      const local = blobPreviewRef.current.get(path);
      if (local) return local;
      if (!loadAttachmentPreview) return null;
      return loadAttachmentPreview(path);
    },
    [loadAttachmentPreview],
  );

  useEffect(() => {
    // 依赖 `inputBlocked` 而不是 `pasteBusy`：宿主在这期间又把 `disabled` 抬起来时，
    // 解锁那一刻同样要把焦点还回去。
    if (inputBlocked || !refocusAfterAttach.current) return;
    refocusAfterAttach.current = false;
    ref.current?.focus();
  }, [inputBlocked]);

  const addAttachmentPaths = useCallback((paths: string[]) => {
    if (paths.length === 0) return;
    setAttachmentPaths((prev) => {
      const next = [...prev];
      for (const p of paths) {
        if (!next.includes(p)) next.push(p);
      }
      return next;
    });
    ref.current?.focus();
  }, []);

  const removeAttachment = useCallback(
    (path: string) => {
      releaseBlobPreview(path);
      setAttachmentPaths((prev) => prev.filter((p) => p !== path));
    },
    [releaseBlobPreview],
  );

  const toggleSkill = useCallback(
    (name: string, enabled: boolean) => {
      setSelectedSkills((prev) => {
        const next = enabled ? (prev.includes(name) ? prev : [...prev, name]) : prev.filter((s) => s !== name);
        onToolDefaultsChange?.({ defaultSkills: next });
        return next;
      });
      ref.current?.focus();
    },
    [onToolDefaultsChange],
  );

  const addConnector = useCallback(
    (name: string, enabled: boolean) => {
      setSelectedConnectors((prev) => {
        const next = enabled ? (prev.includes(name) ? prev : [...prev, name]) : prev.filter((s) => s !== name);
        onToolDefaultsChange?.({ defaultConnectors: next });
        return next;
      });
    },
    [onToolDefaultsChange],
  );

  const toggleExpert = useCallback(
    (id: string, enabled: boolean) => {
      setSelectedExperts((prev) => {
        const next = enabled ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((s) => s !== id);
        onToolDefaultsChange?.({ defaultExperts: next });
        return next;
      });
      ref.current?.focus();
    },
    [onToolDefaultsChange],
  );

  const removeSkill = useCallback(
    (name: string) => {
      setSelectedSkills((prev) => {
        const next = prev.filter((s) => s !== name);
        onToolDefaultsChange?.({ defaultSkills: next });
        return next;
      });
    },
    [onToolDefaultsChange],
  );

  const onTextChange = useCallback((value: string, nextCursor?: number) => {
    const paths = extractMentionPaths(value);
    if (paths.length > 0) {
      setAttachmentPaths((prev) => {
        const next = [...prev];
        for (const p of paths) {
          if (!next.includes(p)) next.push(p);
        }
        return next;
      });
      setText(stripMentions(value));
      if (nextCursor !== undefined) setCursor(nextCursor);
      return;
    }
    setText(value);
    if (nextCursor !== undefined) setCursor(nextCursor);
  }, []);

  const syncCursor = useCallback(() => {
    const el = ref.current;
    if (el) setCursor(el.selectionStart);
  }, []);

  const applyMentionPick = useCallback(
    (path: string) => {
      if (!mention) return;
      const before = text.slice(0, mention.start);
      const after = text.slice(mention.end);
      const next = `${before}${after}`.replace(/[ \t]{2,}/g, " ");
      setText(next);
      pendingCursor.current = before.length;
      setCursor(before.length);
      addAttachmentPaths([path]);
    },
    [mention, text, addAttachmentPaths],
  );

  const attachTransferFiles = useCallback(
    async (files: File[], origin: "paste" | "drop" = "paste", extraPaths: string[] = []) => {
      if (!onPasteAttach || (files.length === 0 && extraPaths.length === 0) || inputBlocked) return false;
      refocusAfterAttach.current = document.activeElement === ref.current;
      setPasteBusy(true);
      try {
        const raw = await onPasteAttach(files, origin, extraPaths);
        // 失败的那一张是空串占位：既能把本地预览对到正确的 `File`，又不会变成空附件。
        const paths = raw.filter((path) => path !== "");
        if (paths.length === 0) return false;
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          // `extraPaths` 在宿主侧先保存，它们的路径排在前面，预览要与 `files` 整体对齐。
          const path = raw[extraPaths.length + i];
          if (!path || !file?.type.startsWith("image/")) continue;
          releaseBlobPreview(path);
          blobPreviewRef.current.set(path, URL.createObjectURL(file));
        }
        addAttachmentPaths(paths);
        return true;
      } catch (e) {
        onPasteAttachError?.(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setPasteBusy(false);
      }
    },
    [inputBlocked, addAttachmentPaths, onPasteAttach, onPasteAttachError, releaseBlobPreview],
  );

  /** 在光标处插入粘贴回来的正文，并把光标停在插入内容之后（受控 textarea 需要显式设回）。 */
  const insertPastedText = useCallback(
    (insert: string, start?: number, end?: number) => {
      if (insert === "") return;
      const el = ref.current;
      const at = start ?? el?.selectionStart ?? text.length;
      const after = end ?? el?.selectionEnd ?? at;
      const caret = at + insert.length;
      pendingCursor.current = caret;
      onTextChange(`${text.slice(0, at)}${insert}${text.slice(after)}`, caret);
    },
    [onTextChange, text],
  );

  /**
   * 把 `text/html` 里的内联图片按顺序还原成附件。系统图片槽位只有一张，多图只能从 HTML 里取；
   * 走 `attachTransferFiles` 是为了复用同一套上传与本地预览，粘贴截图与粘贴提问结果一致。
   */
  const attachInlineImages = useCallback(
    async (dataUrls: string[]) => {
      const files: File[] = [];
      for (let i = 0; i < dataUrls.length; i++) {
        const url = dataUrls[i];
        if (!url) continue;
        try {
          const blob = await blobFromUrl(url);
          const mime = blob.type.startsWith("image/") ? blob.type : "image/png";
          files.push(new File([blob], defaultPasteName(mime, i), { type: mime }));
        } catch {
          /* 单张解码失败只丢这一张，其余图片与正文照常还原 */
        }
      }
      if (files.length === 0) return;
      await attachTransferFiles(files);
    },
    [attachTransferFiles],
  );

  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (inputBlocked) return;
      const html = e.clipboardData.getData("text/html");
      const plain = e.clipboardData.getData("text/plain");
      const copied = readAttachmentClipboard(html);
      if (copied && workspaceRoot && copied.scope === workspaceDraftScope(workspaceRoot)) {
        const paths = copied.paths.flatMap((path) => workspaceAttachmentPath(path, workspaceRoot) ?? []);
        if (paths.length > 0 && paths.length === copied.paths.length) {
          e.preventDefault();
          insertPastedText(copied.body);
          addAttachmentPaths(paths);
          return;
        }
      }
      if (!onPasteAttach) return;
      const inlineImages = htmlDataImageUrls(html);
      if (inlineImages.length > 0) {
        // 本应用「复制整轮提问」写出的负载：图片挂在 `text/html` 上。混合写入会挤掉
        // `text/plain` 视图（Windows 上就是如此，粘贴出来只有图片），所以这块自己接管：
        // 正文优先取 `text/plain`，丢了就从 HTML 里还原，再按顺序还原全部图片。
        // 纯文本视图里还可能带着图片的 `alt`（文件名）行，粘贴前筛掉。
        e.preventDefault();
        insertPastedText(
          stripImageAltLines(plain, html) || htmlToPlainText(html),
        );
        void attachInlineImages(inlineImages);
        return;
      }
      const files = dataTransferFiles(e.clipboardData);
      if (files.length === 0) {
        // 从网页 / 文档（语雀等）拷正文时剪贴板只有 `text/html`，图是远程地址、没有文件也没有
        // data URL。这时默认粘贴会把每张图的文件名（`alt` 或地址最后一段）当成独立一行插进来，
        // 那些 `xxx.png` 是引擎侧认的图片路径——于是变成一串「附件未纳入本轮」。
        // 只删名字对得上的整行，其余正文照常粘贴。
        if (!copied && workspaceRoot && checkFileLinks) {
          const paths = pastedWorkspaceAttachmentPaths(plain, workspaceRoot);
          if (paths.length > 0) {
            e.preventDefault();
            const key = draftKeyRef.current;
            const { selectionStart, selectionEnd } = e.currentTarget;
            refocusAfterAttach.current = document.activeElement === ref.current;
            setPasteBusy(true);
            void checkFileLinks(paths).catch(() => []).then((links) => {
              if (!ref.current || draftKeyRef.current !== key || currentWorkspace.current !== workspaceRoot) return;
              const verified = new Set(links.map(({ absolutePath }) => workspaceAttachmentPath(absolutePath, workspaceRoot)));
              if (paths.every((path) => verified.has(path))) addAttachmentPaths(paths);
              else insertPastedText(plain, selectionStart, selectionEnd);
            }).finally(() => setPasteBusy(false));
            return;
          }
        }
        const cleaned = stripImageAltLines(plain, html);
        if (cleaned !== plain) {
          e.preventDefault();
          insertPastedText(cleaned);
        }
        return;
      }
      // 剪贴板同时带文本时不能吞掉默认粘贴：复制一整轮提问会同时写入文本与图片，
      // 无条件 preventDefault 只留下附件，文本被丢掉（表现为「粘贴出来只有图片」）。
      if (!plain) e.preventDefault();
      void attachTransferFiles(files, "paste");
    },
    [addAttachmentPaths, attachInlineImages, attachTransferFiles, checkFileLinks, inputBlocked, insertPastedText, onPasteAttach, workspaceRoot],
  );

  /**
   * textarea 的全选不包含外面的附件卡片。全选复制整份草稿时主动带上附件，
   * 选区在卡片上则只复制选中的附件。
   */
  const onCopy = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (attachmentPaths.length === 0) return;
      const cards = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-attachment-path]"));
      const el = ref.current;
      const allTextSelected =
        el !== null && e.target === el && el.selectionStart === 0 && el.selectionEnd === el.value.length;
      const sel = window.getSelection();
      const picked = allTextSelected ? cards : cards.filter((card) => sel && !sel.isCollapsed && sel.containsNode(card, true));
      const paths = allTextSelected ? attachmentPaths : picked.flatMap((card) => card.dataset.attachmentPath ?? []);
      if (paths.length === 0) return;
      const urls = picked.flatMap((card) => imageDataUrlFromElement(card.querySelector("img")) ?? []);
      const payload = buildAttachmentClipboard(allTextSelected ? el.value : "", paths, urls, workspaceRoot);
      e.clipboardData.setData("text/plain", payload.text);
      e.clipboardData.setData("text/html", payload.html);
      e.preventDefault();
    },
    [attachmentPaths, workspaceRoot],
  );

  /**
   * 拖放整窗生效：拖到消息区、工具栏或页面空白处都落到当前输入框。
   *
   * `dragenter` / `dragover` 阶段 `dataTransfer` 处于保护模式（`files` 为空、
   * `getAsFile()` 返回 null），只能按 `types` 判定；不 `preventDefault()` 浏览器
   * 就不会派发 `drop`。
   */
  useEffect(() => {
    if (!onPasteAttach || inputBlocked) return;
    const owner = {};
    dropOwners.push(owner);
    let depth = 0;
    const owns = () =>
      dropOwners[dropOwners.length - 1] === owner && ref.current?.offsetParent !== null;
    const release = () => {
      depth = 0;
      setDragOver(false);
    };
    const onWindowDragEnter = (e: DragEvent) => {
      if (!owns() || !dataTransferHasFiles(e.dataTransfer)) return;
      depth += 1;
      setDragOver(true);
    };
    const onWindowDragOver = (e: DragEvent) => {
      if (!owns() || !dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDragOver(true);
    };
    const onWindowDragLeave = () => {
      if (!owns()) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragOver(false);
    };
    const onWindowDrop = (e: DragEvent) => {
      if (!owns()) return;
      release();
      const files = dataTransferFiles(e.dataTransfer);
      // 从聊天窗口拖图时可能没有 `File`，只有 `file://` 路径：交给主进程按路径复制。
      const paths = files.length === 0 ? dataTransferFilePaths(e.dataTransfer) : [];
      // `data.files` 只给第一张时，句柄通道能等到其余几张的真实数据。
      // 请求必须在 drop 的同一 tick 里发起，否则用户手势结束就拿不到了。
      const settled = dataTransferFilesSettled(e.dataTransfer, files);
      if (files.length === 0 && paths.length === 0 && !dataTransferHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      setFoldersDroppedHere(true);
      void settled.then((all) => {
        if (all.length === 0 && paths.length === 0) return;
        return attachTransferFiles(all, "drop", paths);
      });
    };
    window.addEventListener("dragenter", onWindowDragEnter);
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("dragleave", onWindowDragLeave);
    window.addEventListener("drop", onWindowDrop);
    return () => {
      window.removeEventListener("dragenter", onWindowDragEnter);
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("dragleave", onWindowDragLeave);
      window.removeEventListener("drop", onWindowDrop);
      const index = dropOwners.indexOf(owner);
      if (index >= 0) dropOwners.splice(index, 1);
      release();
    };
  }, [attachTransferFiles, inputBlocked, onPasteAttach]);

  // 卡片只问一句：Enter 默认「引用」（只读，不换工作区），⌥/Alt+Enter 直接开成工作区。
  useEffect(() => {
    if (!folderPrompt || folderPrompt.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.isComposing || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      onResolveFolders?.(folderPrompt, e.altKey ? "workspace" : "reference");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [folderPrompt, onResolveFolders]);

  const removeConnector = useCallback(
    (name: string) => {
      setSelectedConnectors((prev) => {
        const next = prev.filter((s) => s !== name);
        onToolDefaultsChange?.({ defaultConnectors: next });
        return next;
      });
    },
    [onToolDefaultsChange],
  );

  /** Full 专家/Skill/MCP catalogs for the searchable count menu (falls back to chips when empty). */
  const toolCatalogs = useMemo(
    () => ({
      skill: (skills ?? []).map((item) => ({ id: item.name, label: item.name, hint: item.description })),
      mcp: (connectors ?? []).map((item) => ({
        id: item.name,
        label: item.name,
        hint: item.description,
        status: item.status,
      })),
      expert: (experts ?? []).map((item) => ({ id: item.id, label: item.name, hint: item.description })),
    }),
    [skills, connectors, experts],
  );

  const onToggleTool = useCallback(
    (kind: ComposerToolKind, id: string, next: boolean) => {
      if (kind === "skill") toggleSkill(id, next);
      else if (kind === "mcp") addConnector(id, next);
      else toggleExpert(id, next);
    },
    [toggleSkill, addConnector, toggleExpert],
  );

  const onManageTool = useCallback(
    (kind: ComposerToolKind) => {
      if (kind === "skill") (onManageSkills ?? onUploadSkill)?.();
      else if (kind === "mcp") onManageConnectors?.();
      else (onManageExperts ?? onUploadExpert)?.();
    },
    [onManageSkills, onUploadSkill, onManageConnectors, onManageExperts, onUploadExpert],
  );

  const selectedExpertChips = useMemo(
    () =>
      selectedExperts.map((id) => ({
        id,
        name: experts.find((e) => e.id === id)?.name ?? id,
      })),
    [selectedExperts, experts],
  );

  const buildSendPayload = useCallback(() => {
    const { mediaPaths, explicitPaths: fileAttachments } = partitionAttachmentPaths(attachmentPaths);
    // 引用目录不是附件（`@path` 是文件语义），但挂在输入框上就是要它进这一轮：
    // 拼一段说明在正文后面，让 agent 自己用工具去读（工具侧已把它加入只读根）。
    const body = composePrompt(text, fileAttachments);
    const withRefs =
      referenceDirs.length === 0
        ? body
        : composeReferenceFolders(body, t("composer.refs.promptHeader"), referenceDirs, sandboxScopes).trim();
    const commentsBlock = formatFileCommentsPrompt(fileComments);
    const quotesBlock = formatQuotesPrompt(quotes);
    const extras = [quotesBlock, commentsBlock].filter(Boolean).join("\n\n");
    const prompt = extras
      ? withRefs
        ? `${withRefs}\n\n${extras}`
        : extras
      : withRefs;
    if (prompt === "" && selectedSkills.length === 0 && selectedConnectors.length === 0 && mediaPaths.length === 0) {
      return null;
    }
    // 本组件的本地选择可能短暂为空（宿主回灌前），而宿主的默认选择就是界面上「已启用」
    // 那一份：只用本地选择就会出现「界面显示启用、请求里没有」。全部移除时 `defaultSkills`
    // 也是空的，所以这里不会把用户清掉的选择又发出去。
    const runSkills = selectedSkills.length > 0 ? selectedSkills : defaultSkills;
    const options: SendOptions = {
      // 打开/点击文件不等于要把它发出去：文件只能经 @ / 右键附加（attachmentPaths）进入本轮。
      attachActiveFile: false,
      attachSelection: false,
      skills: runSkills.length > 0 ? runSkills : undefined,
      connectors: selectedConnectors.length > 0 ? selectedConnectors : undefined,
      // Experts are per-use selection like skills/MCP: always sent (empty = no experts
      // for this run), never resolved from a global registry.
      experts: [...selectedExperts],
      mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
    };
    return { prompt, mode, modelId, options, attachedPaths: [...attachmentPaths] };
  }, [text, attachmentPaths, referenceDirs, sandboxScopes, fileComments, quotes, t, selectedSkills, selectedConnectors, selectedExperts, mode, modelId, attachSelection, dismissedSelection, editor, defaultSkills]);

  const clearComposer = useCallback(() => {
    for (const path of attachmentPaths) {
      releaseBlobPreview(path);
    }
    setText("");
    setAttachmentPaths([]);
    clearFileComments();
    clearQuotes();
    setCommentsOpen(false);
    // Skills/connectors are session-level tool selection — persist across turns until the user changes them.
  }, [attachmentPaths, releaseBlobPreview]);

  const enqueue = useCallback(
    (payload: Omit<QueuedComposerPayload, "id" | "sessionId">) => {
      pushQueue(payload);
      clearComposer();
    },
    [clearComposer, pushQueue],
  );

  /** 插到队首（立即发送路径）：比 `enqueue` 多一个「排在其它排队项前面」。 */
  const enqueueFront = useCallback(
    (payload: Omit<QueuedComposerPayload, "id" | "sessionId">) => {
      pushQueueFront(payload);
      clearComposer();
    },
    [clearComposer, pushQueueFront],
  );

  /**
   * 打断本会话所有活着的（根）run，为队列腾位置。
   * 只取消主 Run 不够：并行分支还活着时 `runActive` 仍为 true，队首不会放行。
   * 子 agent 的 run 跟随父 Run 一起结束，不单独取消。
   */
  const interruptLiveRuns = useCallback(() => {
    if (!onCancelRun) return;
    const targets = liveTaskHubRuns(runningRuns, runningRuns);
    const ids = targets.length > 0 ? targets.map((r) => r.runId) : activeRunId ? [activeRunId] : [];
    for (const id of ids) onCancelRun(id);
  }, [onCancelRun, runningRuns, activeRunId]);

  const submit = useCallback(() => {
    const payload = buildSendPayload();
    if (!payload || inputBlocked) return;

    /** 只有确定发出去了才清空输入框：门控拦下时文本与附件必须原样留着。 */
    const sendNow = async (options: SendOptions): Promise<void> => {
      const sent = await onSend(payload.prompt, payload.mode, payload.modelId, options);
      if (sent !== false) clearComposer();
    };

    if (runActive) {
      // 排队不落 run：会话还有任务在跑时，并行/多任务发送不再走主进程的 held-run 队列 ——
      // 那条路会落一条 `status=created` 的真 run（排队项因此进得了会话/时间线），取消它时
      // 的 CANCELLED 终态又会在时间线上长出一行。改为只入本地队列（编辑/取消纯本地），
      // 由下方「会话跑完 → 放行队首」的 effect 统一发送，那一刻才 createRun。
      // `daemon-held` 是旧语义的回滚开关：仍交给主进程的 daemon 队列。
      if (busyBehavior === "parallel") {
        if (parallelQueueMode === "daemon-held") {
          void sendNow({ ...payload.options, parallel: true });
          return;
        }
        // 并行任务：不动当前 run，作为并行分支直接发出。daemon 并发名额已满时主进程
        // 返回 false（没落任何 run），此时落回本地队列，不吞用户刚写的话。
        void Promise.resolve(
          onSend(payload.prompt, payload.mode, payload.modelId, { ...payload.options, parallel: true }),
        ).then((sent) => {
          if (sent === false) {
            enqueue({
              prompt: payload.prompt,
              mode: payload.mode,
              modelId: payload.modelId,
              options: payload.options,
              preview: queuePreviewText(payload.prompt),
              attachedPaths: payload.attachedPaths,
            });
            return;
          }
          clearComposer();
        });
        return;
      }
      // 运行中发送一律先入队：不自动打断、也不自动并行。
      // 「立即发送」是队列里的手动动作（见 `startQueued`）：那时才取消当前 run 并插到
      // 队首发出；不点就一直按 FIFO 等本轮结束。
      enqueue({
        prompt: payload.prompt,
        mode: payload.mode,
        modelId: payload.modelId,
        options: payload.options,
        preview: queuePreviewText(payload.prompt),
        attachedPaths: payload.attachedPaths,
      });
      return;
    }

    void sendNow(payload.options);
  }, [
    buildSendPayload,
    inputBlocked,
    runActive,
    enqueue,
    onSend,
    clearComposer,
    busyBehavior,
    parallelQueueMode,
  ]);

  useEffect(() => {
    return registerQuoteSendHandler((item) => {
      const prompt = formatQuotesPrompt([item]);
      if (!prompt || inputBlocked) return false;
      const runSkills = selectedSkills.length > 0 ? selectedSkills : defaultSkills;
      const options: SendOptions = {
        attachActiveFile: false,
        attachSelection: false,
        skills: runSkills.length > 0 ? runSkills : undefined,
        connectors: selectedConnectors.length > 0 ? selectedConnectors : undefined,
        experts: [...selectedExperts],
      };
      if (runActive) {
        if (busyBehavior === "parallel" && parallelQueueMode !== "daemon-held") {
          void Promise.resolve(onSend(prompt, mode, modelId, { ...options, parallel: true })).then((sent) => {
            if (sent === false) {
              pushQueue({
                prompt,
                mode,
                modelId,
                options,
                preview: queuePreviewText(prompt),
                attachedPaths: [],
              });
            }
          });
          return true;
        }
        pushQueue({
          prompt,
          mode,
          modelId,
          options,
          preview: queuePreviewText(prompt),
          attachedPaths: [],
        });
        return true;
      }
      return Promise.resolve(onSend(prompt, mode, modelId, options)).then((sent) => sent !== false);
    });
  }, [
    inputBlocked,
    selectedSkills,
    defaultSkills,
    selectedConnectors,
    selectedExperts,
    runActive,
    busyBehavior,
    parallelQueueMode,
    onSend,
    mode,
    modelId,
    pushQueue,
  ]);

  const startQueued = useCallback(
    (item: QueuedComposerPayload) => {
      // 手动放行一条：先出队，避免下面的「会话空闲 → 放行队首」effect 再发一遍。
      removeQueue(item.id);
      const input = {
        prompt: item.prompt,
        mode: item.mode,
        modelId: item.modelId,
        options: item.options,
        preview: item.preview,
        attachedPaths: item.attachedPaths,
      };
      if (!runActive) {
        void Promise.resolve(onSend(item.prompt, item.mode, item.modelId, item.options)).then((sent) => {
          if (sent === false) pushQueue(input);
        });
        return;
      }
      if (busyBehavior === "parallel") {
        void Promise.resolve(
          onSend(item.prompt, item.mode, item.modelId, { ...item.options, parallel: true }),
        ).then((sent) => {
          if (sent === false) pushQueue(input);
        });
        return;
      }
      if (busyBehavior === "interrupt") {
        // 立即发送：插到队首并打断当前任务，放行由空闲 effect 完成。
        // 被打断的那一轮在时间线上是一条「任务已取消」，新的一条自己成轮（不再合并）。
        pushQueueFront(input);
        interruptLiveRuns();
        return;
      }
      pushQueue(input);
    },
    [busyBehavior, interruptLiveRuns, onSend, pushQueue, pushQueueFront, removeQueue, runActive],
  );

  const removeQueued = useCallback(
    (id: number) => {
      removeQueue(id);
    },
    [removeQueue],
  );

  const updateQueued = useCallback(
    (id: number, prompt: string, attachedPaths?: string[]) => {
      updateQueue(id, prompt, attachedPaths);
    },
    [updateQueue],
  );

  const openAddMenu = (panel: ComposerAddPanel = "root") => {
    setAddPanel(panel);
    setAddOpen(true);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && mentionPaths.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => Math.min(mentionPaths.length - 1, i + 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        const path = mentionPaths[mentionIndex];
        if (path) applyMentionPick(path);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        const el = e.currentTarget;
        const after = text.slice(mention!.end);
        const next = `${text.slice(0, mention!.start)}${after}`;
        setText(next);
        pendingCursor.current = mention!.start;
        setCursor(mention!.start);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const path = mentionPaths[mentionIndex];
        if (path) applyMentionPick(path);
        return;
      }
    }
    const enterSends = composerEnterWithCtrl
      ? e.key === "Enter" && e.ctrlKey && !e.nativeEvent.isComposing
      : e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (enterSends) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && skills.length > 0) {
      const el = e.currentTarget;
      const before = el.value.slice(0, el.selectionStart);
      if (before === "" || /\s$/.test(before)) {
        e.preventDefault();
        openAddMenu("skills");
      }
    }
  };

  const selectionScope = sessionId ?? draftScope ?? "__new__";
  const selection = editor.selection;
  const selectionLabel = selection ? selectionRange(selection.startLine, selection.endLine) : "";
  const selectionKey = selection ? `${editor.path ?? ""}:${selection.startLine}-${selection.endLine}` : "";
  const [selTick, setSelTick] = useState(0);
  const prevSelectionKeyRef = useRef<string>(selectionKey);
  const prevScopeRef = useRef<string>(selectionScope);

  // 进入/切到某会话时，记住当时已存在的选区作为基线（不主动展示）；只有在本会话内新框选时才激活。
  if (!baselineSelectionByScope.has(selectionScope)) {
    baselineSelectionByScope.set(selectionScope, selectionKey);
  }
  useEffect(() => {
    if (prevScopeRef.current !== selectionScope) {
      prevScopeRef.current = selectionScope;
      prevSelectionKeyRef.current = selectionKey;
      if (!baselineSelectionByScope.has(selectionScope)) {
        baselineSelectionByScope.set(selectionScope, selectionKey);
      }
      setSelTick((t) => t + 1);
      return;
    }
    if (selectionKey !== prevSelectionKeyRef.current) {
      prevSelectionKeyRef.current = selectionKey;
      if (selectionKey === "") {
        activeSelectionByScope.delete(selectionScope);
        baselineSelectionByScope.set(selectionScope, "");
        setAttachSelection(false);
      } else if (selectionKey !== baselineSelectionByScope.get(selectionScope)) {
        activeSelectionByScope.set(selectionScope, selectionKey);
        setDismissedSelection(null);
        setAttachSelection(true);
      }
      setSelTick((t) => t + 1);
    }
  }, [selectionScope, selectionKey]);

  void selTick;
  const activeKeyForScope = activeSelectionByScope.get(selectionScope);
  const showSelectionChip =
    selection !== null &&
    selectionKey !== "" &&
    activeKeyForScope === selectionKey &&
    selectionKey !== dismissedSelection;

  const dropSelection = useCallback(() => {
    activeSelectionByScope.delete(selectionScope);
    baselineSelectionByScope.set(selectionScope, selectionKey);
    setAttachSelection(false);
    setDismissedSelection(selectionKey);
  }, [selectionScope, selectionKey]);
  const hasDraft = text.trim() !== "" || attachmentPaths.length > 0 || fileComments.length > 0 || quotes.length > 0 || selectedSkills.length > 0 || selectedConnectors.length > 0 || selectedExperts.length > 0;
  const liveRuns = useMemo(() => liveTaskHubRuns(runningRuns, runningRuns), [runningRuns]);
  const queuedCount = queue.length + parallelQueue.length;
  // 徽标的露出条件：只有真的有并发活动才值得挂「运行中 / 排队中」两个按钮，单个主 Run 默认隐藏。
  const showTaskHub = shouldShowTaskHub(liveRuns, queuedCount);
  // 面板不出现时只剩「N 个运行中」兜底，而兜底同样只在确实不止一个任务时才露头。
  const simpleWorkingCount = showTaskHub || workingCount <= 1 ? 0 : workingCount;
  const showPlanHint = !planHintDismissed && mode === "auto" && suggestPlanMode(text);
  const showActivityPills = reviewCount > 0 || simpleWorkingCount > 0;
  const showStatusPrimary = showActivityPills || showTaskHub;
  const showStatusBar = showStatusPrimary;

  return (
    <footer className="composer">
      {showPlanHint && (
        <div className="composer-plan-hint" role="note">
          <span>{t("composer.planHint")}</span>
          <button type="button" className="btn btn-link" onClick={() => onModeChange("plan")}>
            {t("composer.planHint.switch")}
          </button>
          <button type="button" className="btn btn-link" onClick={() => setPlanHintDismissed(true)}>
            {t("composer.planHint.dismiss")}
          </button>
        </div>
      )}
      {pendingPlan && pendingPlan.plan.decision === "pending" && onDecidePlan ? (
        <div className="composer-plan-dock activity-stream">
          <PlanCard
            key={`plan-dock-${pendingPlan.runId}`}
            runId={pendingPlan.runId}
            item={pendingPlan.plan}
            dock
            presentation="harness"
            executeAfterApprove={planExecuteAfterApprove}
            onDecide={onDecidePlan}
            onOpenPlan={onOpenPlan}
          />
        </div>
      ) : null}
      {pendingQuestion && pendingQuestion.item.decision === "pending" && onDecideQuestions ? (
        <div className="composer-questions-dock activity-stream">
          <QuestionsCard
            runId={pendingQuestion.runId}
            item={pendingQuestion.item}
            dock
            presentation="harness"
            onDecide={onDecideQuestions}
          />
        </div>
      ) : null}
      {(fileComments.length > 0 || quotes.length > 0 || (sandboxScopes?.length ?? 0) > 0) && (
        <div className="context-row" ref={ctxRowRef} aria-label={t("composer.context.aria")}>
          {quotes.length > 0 ? (
            <div className="composer-comments-anchor">
              {quotesOpen && (
                <div className="composer-comments-popover" role="dialog" aria-label={t("quote.listAria")}>
                  {quotes.map((q, idx) => (
                    <div key={q.id} className="composer-comments-item">
                      <div className="composer-comments-item-head">
                        <span className="composer-comments-line">{`#${idx + 1}`}</span>
                        <button
                          type="button"
                          className="composer-comments-del"
                          aria-label={t("quote.remove")}
                          onClick={() => removeQuote(q.id)}
                        >
                          ×
                        </button>
                      </div>
                      <button
                        type="button"
                        className="user-msg-quote-text user-msg-quote-text-btn"
                        title={t("quote.locate")}
                        onClick={() => {
                          locateQuoteInConversation(q.text, q.runId);
                          setQuotesOpen(false);
                        }}
                      >
                        {q.text}
                      </button>
                      <input
                        type="text"
                        className="composer-quote-comment-input"
                        placeholder={t("quote.placeholder")}
                        value={q.comment ?? ""}
                        onChange={(e) => updateQuoteComment(q.id, e.target.value)}
                      />
                    </div>
                  ))}
                </div>
              )}
              <div className="ctx-chip-wrap on composer-comments-chip">
                <button
                  type="button"
                  className="ctx-chip-main"
                  onClick={() => toggleCtxPanel("quotes")}
                  aria-expanded={quotesOpen}
                >
                  ❝ {quotes.length} {quotes.length === 1 ? "Quote" : "Quotes"}
                </button>
                <button
                  type="button"
                  className="ctx-chip-remove"
                  title={t("quote.clearAll")}
                  aria-label={t("quote.clearAll")}
                  onClick={() => clearQuotes()}
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            </div>
          ) : null}
          {fileComments.length > 0 ? (
            <div className="composer-comments-anchor">
              {commentsOpen && (
                <div className="composer-comments-popover" role="dialog" aria-label="文件批注列表">
                  {groupedFileComments.map(([filePath, list]) => {
                    const base = filePath.split(/[\\/]/).pop() || filePath;
                    return (
                      <div key={filePath} className="composer-comments-group">
                        <div className="composer-comments-file">
                          {onOpenAttachment ? (
                            <button
                              type="button"
                              className="composer-comments-filename-btn"
                              title={`打开 ${filePath}`}
                              onClick={() => {
                                onOpenAttachment(filePath);
                                setCommentsOpen(false);
                              }}
                            >
                              {base}
                            </button>
                          ) : (
                            <span className="composer-comments-filename" title={filePath}>{base}</span>
                          )}
                          <span className="composer-comments-count">{list.length}</span>
                        </div>
                        {list.map((c) => {
                          const locate = onOpenAttachment
                            ? () => {
                                onOpenAttachment(c.path, c.startLine, c.endLine);
                                setCommentsOpen(false);
                              }
                            : undefined;
                          const snippet = formatCommentSnippet(c.snippet);
                          return (
                            <div key={c.id} className="composer-comments-item">
                              <div className="composer-comments-item-head">
                                {locate ? (
                                  <button
                                    type="button"
                                    className="composer-comments-line composer-comments-locate"
                                    title={t("comment.locate")}
                                    onClick={locate}
                                  >
                                    {formatLineRange(c.startLine, c.endLine)}
                                  </button>
                                ) : (
                                  <span className="composer-comments-line">
                                    {formatLineRange(c.startLine, c.endLine)}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="composer-comments-del"
                                  aria-label="删除批注"
                                  onClick={() => removeFileComment(c.id)}
                                >
                                  ×
                                </button>
                              </div>
                              {snippet ? (
                                locate ? (
                                  <button
                                    type="button"
                                    className="composer-comments-snippet composer-comments-locate"
                                    title={t("comment.locate")}
                                    onClick={locate}
                                  >
                                    {snippet}
                                  </button>
                                ) : (
                                  <div className="composer-comments-snippet">{snippet}</div>
                                )
                              ) : null}
                              {locate ? (
                                <button
                                  type="button"
                                  className="composer-comments-text composer-comments-locate"
                                  title={t("comment.locate")}
                                  onClick={locate}
                                >
                                  {c.comment}
                                </button>
                              ) : (
                                <div className="composer-comments-text">{c.comment}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="ctx-chip-wrap on composer-comments-chip">
                <button
                  type="button"
                  className="ctx-chip-main"
                  onClick={() => toggleCtxPanel("comments")}
                  aria-expanded={commentsOpen}
                >
                  <Icon name="message" size={11} /> {fileComments.length} {fileComments.length === 1 ? "Comment" : "Comments"}
                </button>
                <button
                  type="button"
                  className="ctx-chip-remove"
                  title="清空全部批注"
                  aria-label="清空全部批注"
                  onClick={() => clearFileComments()}
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            </div>
          ) : null}
          {(sandboxScopes?.length ?? 0) > 0 ? (
            <div className="composer-comments-anchor">
              {refsOpen && (
                <div className="composer-comments-popover" role="dialog" aria-label="参考目录列表">
                  {sandboxScopes!.map((dir) => (
                    <div key={dir.path} className="composer-comments-item-head">
                      <button
                        type="button"
                        className="composer-comments-filename-btn"
                        title={dir.path}
                        onClick={() => onRevealReferenceDir?.(dir.path)}
                      >
                        {scopeLabel(dir.path)}
                      </button>
                      <button
                        type="button"
                        className="composer-comments-line composer-comments-mode"
                        disabled={!onSetSandboxScopeMode}
                        title={t("composer.sandbox.dirs.toggleMode")}
                        onClick={() => onSetSandboxScopeMode?.(dir.path, dir.mode === "write" ? "read" : "write")}
                      >
                        {dir.mode === "write" ? t("composer.sandbox.dirs.write") : t("composer.sandbox.dirs.read")}
                      </button>
                      <button
                        type="button"
                        className="composer-comments-del"
                        aria-label={t("composer.sandbox.dirs.remove")}
                        onClick={() => onRemoveSandboxScope?.(dir.path)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="ctx-chip-wrap on composer-comments-chip">
                <button
                  type="button"
                  className="ctx-chip-main"
                  onClick={() => toggleCtxPanel("refs")}
                  aria-expanded={refsOpen}
                >
                  <Icon name="folder" size={11} /> {sandboxScopes!.length}{" "}
                  {sandboxScopes!.length === 1 ? "Folder" : "Folders"}
                </button>
                <button
                  type="button"
                  className="ctx-chip-remove"
                  title="清空全部参考目录"
                  aria-label="清空全部参考目录"
                  onClick={() => sandboxScopes!.forEach((d) => onRemoveSandboxScope?.(d.path))}
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}
      {showStatusBar ? (
        <div className="composer-status-bar">
          <div className="composer-status-primary">
            {showActivityPills ? (
              <ComposerActivityPills reviewCount={reviewCount} workingCount={simpleWorkingCount} />
            ) : null}
            {showTaskHub && queueKey ? (
              <ComposerTaskHub
                runningRuns={runningRuns}
                mainRunId={mainRunId}
                queue={queue}
                parallelQueue={parallelQueue}
                // 会话仍在跑时禁用行内「立即开始」：放行=「运行中的任务全部结束」，
                // 手动提前启动等于绕开它去建一条 daemon held run（排队项就又变成 run 了）。
                // `daemon-held` 回滚档下保持旧行为，不禁用。
                canStart={connected && (!runActive || parallelQueueMode === "daemon-held" || busyBehavior !== "wait")}
                onStartQueued={startQueued}
                onRemoveQueued={removeQueued}
                onUpdateQueued={updateQueued}
                onStartParallelQueued={onParallelQueueStart}
                onRemoveParallelQueued={onParallelQueueRemove}
                onUpdateParallelQueued={onParallelQueueUpdate}
                onOpenTaskDetail={onOpenTaskDetail}
                onCancelRun={onCancelRun}
                loadPreview={resolveAttachmentPreview}
                onPasteAttach={onPasteAttach}
                onPasteAttachError={onPasteAttachError}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        className={`composer-box${dragOver ? " composer-box-drag" : ""}${mentionOpen ? " composer-box-mention" : ""}${isExpanded ? " composer-box--expanded" : ""}`}
        onCopy={onCopy}
      >
        <MentionPicker
          open={mentionOpen}
          paths={mentionPaths}
          loading={mentionLoading}
          error={mentionError}
          selectedIndex={mentionIndex}
          onSelectedIndexChange={setMentionIndex}
          onPick={applyMentionPick}
        />
        <ComposerAttachments
          paths={attachmentPaths}
          onRemove={removeAttachment}
          onOpen={(path) => onOpenAttachment?.(path)}
          loadPreview={resolveAttachmentPreview}
        />
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder={t(
            mode === "plan" && !runActive
              ? "composer.placeholder.plan"
              : runActive
                ? "composer.placeholder.followUp"
                : connected
                  ? "composer.placeholder.connected"
                  : connectionStatus === "starting"
                    ? "composer.placeholder.starting"
                    : connectionStatus === "disconnected"
                      ? "composer.placeholder.offline"
                      : "composer.placeholder.connecting",
          )}
          aria-busy={!connected && connectionStatus !== "disconnected"}
          onChange={(e) => onTextChange(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onKeyUp={syncCursor}
          onClick={syncCursor}
          onSelect={syncCursor}
          onPaste={onPaste}
          disabled={!canEdit}
          spellCheck={false}
        />
        <div className="composer-toolbar">
          <div className="toolbar-controls">
            <div className="composer-add-wrap">
              <button
                type="button"
                className={`composer-add-btn${addOpen ? " open" : ""}`}
                title={t("composer.add.open")}
                disabled={!canEdit}
                aria-expanded={addOpen}
                onClick={() => (addOpen ? setAddOpen(false) : openAddMenu("root"))}
              >
                <Icon name="plus" size={16} />
              </button>
              <ComposerAddMenu
                open={addOpen}
                panel={addPanel}
                disabled={!canEdit}
                mode={mode}
                skills={skills}
                connectors={connectors}
                experts={experts}
                marketExperts={marketExperts}
                selectedSkills={selectedSkills}
                selectedConnectors={selectedConnectors}
                selectedExperts={selectedExperts}
                onOpenChange={setAddOpen}
                onPanelChange={setAddPanel}
                onModeChange={onModeChange}
                onPickFile={onPickFile}
                onToggleSkill={toggleSkill}
                onToggleConnector={addConnector}
                onToggleExpert={toggleExpert}
                onInstallExpert={onInstallExpert}
                onOpenSkillDetail={onOpenSkillDetail}
                onOpenConnectorDetail={onOpenConnectorDetail}
                onOpenExpertDetail={onOpenExpertDetail}
                onManageSkills={onManageSkills}
                onUploadSkill={onUploadSkill}
                onManageConnectors={onManageConnectors}
                onUploadExpert={onUploadExpert}
                onManageExperts={onManageExperts}
              />
            </div>
            <ComposerToolCounts
              skills={selectedSkills}
              connectors={selectedConnectors}
              experts={selectedExpertChips}
              disabled={!canEdit}
              onRemoveSkill={removeSkill}
              onRemoveConnector={removeConnector}
              onRemoveExpert={canEdit ? (id) => toggleExpert(id, false) : undefined}
              catalogs={toolCatalogs}
              onToggle={onToggleTool}
              onManage={onManageTool}
            />
            {!hidden.memory && onMemoryPolicyChange ? (
              <ComposerMemoryToggle
                value={memoryPolicy ?? "inherit"}
                count={memoryCount}
                preview={memoryPreview}
                moreText={memoryMoreText}
                disabled={!canEdit}
                onChange={onMemoryPolicyChange}
                onOpenSettings={onOpenMemorySettings ?? onOpenSettings}
              />
            ) : null}
            {!hidden.sandbox ? (
              <ComposerSandboxToggles
                value={sandboxScope}
                mode={mode}
                disabled={!canEdit}
                onChange={onSandboxScopeChange}
                referenceScopes={sandboxScopes}
                workspaceRoot={workspaceRoot ?? null}
                onAddReferenceDir={onAddSandboxScope}
                onSetReferenceDirMode={onSetSandboxScopeMode}
                onRemoveReferenceDir={onRemoveSandboxScope}
              />
            ) : null}
            {!hidden.mode ? <ComposerModePicker mode={mode} disabled={!canEdit} onChange={onModeChange} /> : null}
          </div>
          <div className="composer-toolbar-send">
            {modelOptions.length > 0 ? (
              <ComposerPicker
                variant="model"
                value={modelId}
                options={modelOptions}
                onChange={onModelChange}
                efforts={modelEfforts}
                onEffortChange={onModelEffortChange}
                globalEffort={globalEffort}
                onGlobalEffortChange={onGlobalEffortChange}
                contexts={modelContexts}
                onContextChange={onModelContextChange}
                disabled={!canEdit}
                ariaLabel={t("composer.model.aria")}
                onManageModels={onOpenSettings}
                adaptiveLabel
              />
            ) : null}
            {runActive && activeRunId && onCancelRun ? (
              <button className="send-btn send-btn-stop" title={t("composer.stop")} aria-label={t("composer.stop")} onClick={() => onCancelRun(activeRunId)}>
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button className="send-btn" title={t("composer.send")} onClick={submit} disabled={!canEdit || !hasDraft}>
                <Icon name="arrow-up" size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
      {dragOver ? (
        <div className="composer-drop-veil">
          <div className="composer-drop-card">{t("composer.drop.hint")}</div>
        </div>
      ) : null}
      {folderPrompt && folderPrompt.length > 0 && !dragOver
        ? createPortal(
            <div className="composer-folder-veil">
          <div className="composer-folder-card" role="group" aria-label={t("composer.folder.title")}>
            <button
              type="button"
              className="composer-folder-close"
              title={t("composer.folder.dismiss")}
              aria-label={t("composer.folder.dismiss")}
              onClick={() => dismissFolders?.()}
            >
              <Icon name="x" size={13} />
            </button>
            <div className="composer-folder-head">
              <Icon name="folder" size={15} />
              <span className="composer-folder-title">{t("composer.folder.title")}</span>
            </div>
            <div className="composer-folder-names">
              {folderPrompt.map((dir) => (
                <span className="composer-folder-name" key={dir} title={dir}>
                  {dirLabel(dir)}
                </span>
              ))}
            </div>
            <div className="composer-folder-actions">
              <button
                type="button"
                className="composer-folder-option is-primary"
                onClick={() => onResolveFolders?.(folderPrompt, "reference")}
              >
                <span className="composer-folder-option-label">{t("composer.folder.reference")}</span>
                <span className="composer-folder-option-hint">{t("composer.folder.referenceHint")}</span>
              </button>
              {folderPrompt.length === 1 ? (
              <button
                type="button"
                className="composer-folder-option"
                onClick={() => onResolveFolders?.(folderPrompt, "workspace")}
              >
                <span className="composer-folder-option-label">{t("composer.folder.workspace")}</span>
                <span className="composer-folder-option-hint">{t("composer.folder.workspaceHint")}</span>
              </button>
            ) : (
              // 一次只能开一个工作区：多目录时只给「引用」，不让剩下几个静静消失。
              <span className="composer-folder-note">{t("composer.folder.multiHint")}</span>
            )}
            </div>
          </div>
            </div>,
            document.body,
          )
        : null}
    </footer>
  );
}

export type { ComposerSkillOption, ComposerConnectorOption };
