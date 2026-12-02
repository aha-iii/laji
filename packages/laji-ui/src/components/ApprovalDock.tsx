import { summarizeArgs } from "@laji/client-core/shared/args";
import type { ApprovalChoice, ModeSwitchChoice, PlanChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo, ModeSwitchItem, PlanItem, QuestionsItem } from "@laji/client-core/shared/model";
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import { buildApprovalHarnessModel } from "../approval-harness-model";
import { harnessApprovalBlurb } from "../harness-approval-blurb";
import { useT } from "../i18n";
import type { WebviewI18n } from "../i18n";
import { ApprovalCountdown } from "./ApprovalCountdown";
import { Icon } from "./Icon";
import { ModeSwitchCard } from "./ModeSwitchCard";
import { PlanCard } from "./PlanCard";
import type { OpenPlanPayload } from "./PlanCard";
import { QuestionsCard } from "./QuestionsCard";
import type { QuestionsChoice } from "./QuestionsCard";
import { parsePlanTitle } from "../run-activity";
import { MODE_SWITCH_LABEL_KEY } from "./mode-switch-harness";

/** 一条待办属于**别的**会话时才有：卡片上标出来源会话。 */
interface AttentionSource {
  /**
   * 审批坞收的是主进程汇总的全部保留会话待办，不标的话用户会以为这条是当前会话的。
   * 决定仍按 `runId` 路由（主进程按 runId 找回会话），不需要先切过去。
   */
  sessionRootRunId?: string;
  sessionTitle?: string | null;
}

/**
 * 坞里的一条待办。四种都是「不回答就跑不下去」，所以共用一张主卡 / 一条行。
 *
 * 只区分 `kind`，不区分通道：早先每种卡各有一个落点（审批在右下角、计划在 Composer 上沿、
 * 模式切换只在流内），用户必然会漏看其中几个。
 */
export type AttentionItem =
  | ({ kind: "approval"; runId: string; approval: ApprovalInfo } & AttentionSource)
  | ({ kind: "plan"; runId: string; plan: PlanItem } & AttentionSource)
  | ({ kind: "questions"; runId: string; item: QuestionsItem } & AttentionSource)
  | ({ kind: "modeSwitch"; runId: string; item: ModeSwitchItem } & AttentionSource);

/** 非审批三类（坞里走「复用各自卡片」那条分支）。 */
type PendingCard = Exclude<AttentionItem, { kind: "approval" }>;

/** 四种卡各自的 callId：拖动位置、出栈判定、倒计时都按它记账。 */
export function attentionCallId(item: AttentionItem): string {
  switch (item.kind) {
    case "approval":
      return item.approval.callId;
    case "plan":
      return item.plan.callId;
    default:
      return item.item.callId;
  }
}

/** 还在等回应的那条（已裁决的由调用方过滤，这里兼容直接传全量）。 */
function isPending(item: AttentionItem): boolean {
  switch (item.kind) {
    case "approval":
      return item.approval.decision === "pending";
    case "plan":
      return item.plan.decision === "pending";
    default:
      return item.item.decision === "pending";
  }
}

/** 行列表那一行：四类共用「类型点 + 类型 + 标题 + 倒计时」。通知面板与坞共用这一份。 */
export interface AttentionRowModel {
  tag: string;
  name: string;
  severe: boolean;
  timeoutSecs?: number;
}

export function attentionRowModel(item: AttentionItem, t: WebviewI18n["t"]): AttentionRowModel {
  switch (item.kind) {
    case "approval": {
      const model = buildApprovalHarnessModel(item.approval, t);
      return {
        tag: model.tagLabel,
        name: `${model.verb ? `${model.verb} ` : ""}${model.name}`,
        severe: SEVERE.has(item.approval.risk ?? ""),
        timeoutSecs: item.approval.timeoutSecs,
      };
    }
    case "plan":
      return {
        tag: "Plan",
        name: parsePlanTitle(item.plan.planMarkdown) ?? t("plan.aria"),
        severe: false,
        timeoutSecs: undefined,
      };
    case "questions":
      return {
        tag: "Ask",
        name: item.item.steps?.[0]?.prompt ?? item.item.prompt,
        severe: false,
        timeoutSecs: undefined,
      };
    case "modeSwitch":
      return {
        tag: "Mode",
        name: t(MODE_SWITCH_LABEL_KEY[item.item.targetMode] ?? "mode.auto"),
        severe: false,
        timeoutSecs: undefined,
      };
  }
}

interface Props {
  items: AttentionItem[];
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onDecidePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onDecideQuestions(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
  onDecideModeSwitch(runId: string, callId: string, choice: ModeSwitchChoice): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  /** 跳到会话里这条卡片（审批按 `data-approval-call-id` 找）；跨会话项带上它所属的会话。 */
  onLocate(callId: string, sessionRootRunId?: string): void;
  /** 递增即展开坞：标题栏的入口靠它把收起的坞重新拉出来。 */
  openSignal?: number;
  /** 指定坞里展开哪一条（通知面板点行时用）：换一次就重新生效。 */
  focusSignal?: { callId: string; nonce: number } | null;
  /** 卡片外观（设置 → 外观），默认 `stack`；原型 docs/prototypes/agent-corner-card-variants.html。 */
  dockStyle?: ApprovalDockStyle;
}

/**
 * 右下角卡片的三套外观：
 * - `stack`：紧凑行 + 左缘色条，按钮平铺在底栏（默认，信息密度最高）；
 * - `glass`：磨砂底 + 拒绝｜允许 合成一颗分段按钮，入口收进每一条原因行；
 * - `single`：一次只站一张，大标题 + 全宽按钮 + 卡外翻页。
 */
export type ApprovalDockStyle = "stack" | "glass" | "single";

/** 决策后留 450ms 灰态作操作确认，再从浮窗出栈。 */
const SETTLE_MS = 450;

const SEVERE = new Set(["high", "critical"]);

/**
 * 每张卡各自的拖动位置（视口坐标），按 `callId` 分开存。
 *
 * 必须「一卡一位」：早先是整个浮窗共用一个坐标，拖一张所有卡一起走；而且那个坐标是持久化的，
 * 于是只剩一张审批时它仍会按上次拖到的地方出现（屏幕中间），而不是从右下角往上站。
 */
const CARDS_KEY = "laji.approvalDock.cards";
/** 收起后的胶囊仍是单独一个，位置自己记。
 * v2：v1 里存的是“默认就收起”之前拖过的位置，旧坐标会让胶囊停在屏幕中间；换键让它回右下角一次。 */
const PILL_KEY = "laji.approvalDock.pill.v2";
const PILL_ID = "__pill__";
const EDGE = 8;
const CARD_WIDTH = () => Math.min(380, Math.max(120, globalThis.innerWidth - 40));

type Vec = { x: number; y: number };

function asVec(value: unknown): Vec | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)
    ? { x, y }
    : null;
}

function readJson(key: string): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function readCards(): Record<string, Vec> {
  const raw = readJson(CARDS_KEY);
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, Vec> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const hit = asVec(value);
    if (hit) out[id] = hit;
  }
  return out;
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式 / 配额满：位置不持久化，不影响拖动本身。 */
  }
}

/** 夹在视口内：窗口变小后不能把浮窗留在看不见的地方。 */
function clampPos(x: number, y: number, w: number, h: number): Vec {
  const maxX = Math.max(EDGE, globalThis.innerWidth - w - EDGE);
  const maxY = Math.max(EDGE, globalThis.innerHeight - h - EDGE);
  return { x: Math.min(Math.max(x, EDGE), maxX), y: Math.min(Math.max(y, EDGE), maxY) };
}

function argsSummaryOf(approval: ApprovalInfo): string {
  const summary = summarizeArgs(approval.toolName, approval.argumentsJson).trim();
  return summary === "{}" ? "" : summary;
}

/**
 * 右下角审批浮窗：待办入口，不做留档。
 *
 * 与原型 `docs/prototypes/approval-dock-card.html` 对齐的三条行为：
 * - 允许 / 拒绝 / 本次运行全部允许 → 原地转灰态（结果徽标落在告警卡右上角）450ms 后出栈；
 * - 倒计时归零 → 直接出栈（超时即自动拒绝，真正的裁决仍由 daemon 事件收尾）；
 * - ✕ 只收起、不拒绝，原地留一枚「待审批 N」胶囊可召回。
 *
 * 结果不在这里留档：会话流里那条审批块才是记录（`ApprovalReasonNotice` 的决策态）。
 */
/** 浮窗右上角的一组窗口按钮：− 缩小（收成胶囊，不拒绝），✕ 关闭（这一批不再弹）。 */
function DockWindowButtons({ onMinimize, onClose }: { onMinimize: () => void; onClose: () => void }) {
  const t = useT();
  return (
    <span className="approval-dock-hdbtns">
      <button
        type="button"
        className="approval-dock-x approval-dock-min"
        title={t("approval.dock.collapse")}
        aria-label={t("approval.dock.collapseAria")}
        onClick={onMinimize}
      >
        −
      </button>
      <button
        type="button"
        className="approval-dock-x"
        title={t("approval.dock.close.title")}
        aria-label={t("approval.dock.close")}
        onClick={onClose}
      >
        ✕
      </button>
    </span>
  );
}

export function ApprovalDock({
  items,
  onApprove,
  onDecidePlan,
  onDecideQuestions,
  onDecideModeSwitch,
  onOpenPlan,
  onLocate,
  openSignal,
  focusSignal,
  dockStyle = "stack",
}: Props) {
  const t = useT();
  const single = dockStyle === "single";
  // 默认就收起：坞一出现只给右下角那枚胶囊，想看内容再点开（标题栏入口 / 铃铛 / 点胶囊）。
  const [collapsed, setCollapsed] = useState(true);
  /** ✕ 关闭：本批待审批不再弹；有新的一单进来时自动回来。 */
  const [dismissed, setDismissed] = useState(false);
  const [settling, setSettling] = useState<ReadonlyMap<string, "allowed" | "denied">>(() => new Map());
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedArgs, setExpandedArgs] = useState<ReadonlySet<string>>(() => new Set());
  /** 坞里只站一张主卡，其余折成上方一条一行；点哪条哪条上主卡。 */
  const [focusId, setFocusId] = useState<string | null>(null);
  /** `single` 外观的翻页：一次只显示 visible 里的一张，页号越界时按长度取模。 */
  const [page, setPage] = useState(0);

  // 标题栏入口：点一次就把收起的坞重新拉出来（收起态下坞只剩胶囊，卡片全被藏了）。
  useEffect(() => {
    if (!openSignal) return;
    setCollapsed(false);
    setDismissed(false);
  }, [openSignal]);

  // 通知面板点某一行：展开坞并把那张卡换到前面（面板不自己做决策）。
  useEffect(() => {
    if (!focusSignal) return;
    setCollapsed(false);
    setDismissed(false);
    setFocusId(focusSignal.callId);
  }, [focusSignal]);
  const [cardPos, setCardPos] = useState<Record<string, Vec>>(readCards);
  const [pillPos, setPillPos] = useState<Vec | null>(() => asVec(readJson(PILL_KEY)));
  const [dragging, setDragging] = useState(false);
  const [, forceTick] = useState(0);
  const deadlines = useRef(new Map<string, number>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const dockRef = useRef<HTMLDivElement | null>(null);
  const grab = useRef<{ id: string; dx: number; dy: number; w: number; h: number } | null>(null);
  /** 胶囊拖动过：松手时不触发「展开」。 */
  const grabbed = useRef(false);

  // 只在松手后落盘：拖动中每帧写 localStorage 会卡主线程。
  useEffect(() => {
    if (!dragging) writeJson(CARDS_KEY, cardPos);
  }, [cardPos, dragging]);

  useEffect(() => {
    writeJson(PILL_KEY, pillPos);
  }, [pillPos]);

  // 卡片出栈（裁决 / 超时 / 收起）后它那份坐标就没意义了：不扫就只会在 localStorage 里越积越多。
  useEffect(() => {
    const alive = new Set(items.map(attentionCallId));
    setCardPos((prev) => {
      const stale = Object.keys(prev).filter((id) => !alive.has(id));
      if (stale.length === 0) return prev;
      const next = { ...prev };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [items]);

  // 窗口缩小 / 换分辨率：把浮窗拉回可视区，而不是让它飘在外面。
  useEffect(() => {
    const onResize = () => {
      setPillPos((prev) => (prev ? clampPos(prev.x, prev.y, 160, 34) : prev));
      setCardPos((prev) => {
        let moved = false;
        const next: Record<string, Vec> = {};
        for (const [id, p] of Object.entries(prev)) {
          const hit = clampPos(p.x, p.y, CARD_WIDTH(), 96);
          if (hit.x !== p.x || hit.y !== p.y) moved = true;
          next[id] = hit;
        }
        return moved ? next : prev;
      });
    };
    globalThis.addEventListener("resize", onResize);
    return () => globalThis.removeEventListener("resize", onResize);
  }, []);

  const visible = items.filter((p) => isPending(p) && !gone.has(attentionCallId(p)));
  // 收起后的胶囊文案跟着内容走：只有审批才叫「待审批」，问答/计划/模式切换都是「待处理」。
  const hasApproval = visible.some((p) => p.kind === "approval");
  const liveIds = items.filter(isPending).map(attentionCallId).join(",");
  const seenIds = useRef(liveIds);

  // ✕ 关掉的是「这一批」：只有新的一单闯进来才自动重新弹出，同一批不会自己回来。
  useEffect(() => {
    const prev = new Set(seenIds.current.split(","));
    const fresh = liveIds.split(",").some((id) => id !== "" && !prev.has(id));
    seenIds.current = liveIds;
    if (fresh) {
      setDismissed(false);
      // 坞默认是收起的：被 ✕ 关掉后新的一单闯进来，也回到胶囊，别一上来就铺一张大卡。
      // 正展开看着的时候来新卡则保持展开，不抢用户的阅读位置。
      if (dismissed) setCollapsed(true);
    }
  }, [liveIds]);

  // 到点时间只在第一次看到这一单时算一次：之后每帧重算会让倒计时跟着渲染漂移。
  useEffect(() => {
    const alive = new Set(items.map(attentionCallId));
    // 只有审批带 deadline；模式切换的 15s 由卡片自己的倒计时负责，不在这里重复。
    for (const item of items) {
      const callId = attentionCallId(item);
      const timeoutSecs = item.kind === "approval" ? item.approval.timeoutSecs : undefined;
      if (!deadlines.current.has(callId) && timeoutSecs !== undefined && timeoutSecs > 0) {
        deadlines.current.set(callId, Date.now() + timeoutSecs * 1000);
      }
    }
    for (const callId of [...deadlines.current.keys()]) {
      if (!alive.has(callId)) deadlines.current.delete(callId);
    }
  }, [items]);

  // pending 消失（daemon 裁决 / 超时）后清掉本地痕迹，免得 callId 复用时被当成「已出栈」。
  useEffect(() => {
    const alive = new Set(items.map(attentionCallId));
    setGone((prev) => {
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
    setSettling((prev) => {
      const next = new Map([...prev].filter(([id]) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  // 只有真的有卡时才走 1Hz 心跳：没有待审批就不该每秒唤醒一次浮窗。
  useEffect(() => {
    if (visible.length === 0) return;
    const id = setInterval(() => forceTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [visible.length]);

  useEffect(
    () => () => {
      for (const id of timers.current) clearTimeout(id);
      timers.current.clear();
    },
    [],
  );

  // 到点即出栈。真正的拒绝由 daemon 的 deadline 分支裁决，这里只负责让浮窗不再挂着。
  useEffect(() => {
    const now = Date.now();
    const expired = items
      .map(attentionCallId)
      .filter((callId) => {
        const at = deadlines.current.get(callId);
        return at !== undefined && now >= at;
      });
    if (expired.length === 0) return;
    // 返回同引用表示「没变化」，否则每次渲染都会新建 Set 再触发一次渲染。
    setGone((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const callId of expired) {
        if (next.has(callId)) continue;
        next.add(callId);
        changed = true;
      }
      return changed ? next : prev;
    });
  });

  // 无卡就完全不入 DOM：浮窗不能占着一个空壳。
  if (visible.length === 0) return null;
  // ✕ 关闭后整坞撤走；标题栏 / 铃铛能把它叫回来。
  if (dismissed) return null;

  // 坞里只站一张：没指定就取队首（最新那单），其余折成上面的行列表。
  // `single` 外观改成按页号取一张：翻页即换主卡，行列表不出现（页脚显示 1 / N）。
  const focusIdx = focusId === null ? -1 : visible.findIndex((p) => attentionCallId(p) === focusId);
  const pageIdx =
    focusIdx >= 0 ? focusIdx : single ? ((page % visible.length) + visible.length) % visible.length : 0;
  const primary = visible[pageIdx];
  // `glass` 不折叠：每一条都摊成完整的一行（分段按钮各自在手），面板底只留一个「本次全部允许」。
  const rest = dockStyle === "stack" ? visible.filter((p) => p !== primary) : [];
  const shown = primary ? (dockStyle === "glass" ? visible : [primary]) : [];

  const turnPage = (delta: number) => {
    // 手动翻页后焦点失效，否则 focusIdx 会把页号一直拉回同一张。
    setFocusId(null);
    setPage((prev) => prev + delta);
  };

  const settle = (item: { runId: string; approval: ApprovalInfo }, choice: ApprovalChoice) => {
    const callId = item.approval.callId;
    onApprove(item.runId, callId, choice);
    setSettling((prev) => new Map(prev).set(callId, choice === "deny" ? "denied" : "allowed"));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setSettling((prev) => {
        const next = new Map(prev);
        next.delete(callId);
        return next;
      });
      setGone((prev) => new Set(prev).add(callId));
    }, SETTLE_MS);
    timers.current.add(timer);
  };

  // 翻页器属于「一次一张」外观本身，不属于审批卡：主卡换成问答 / 计划 / 模式切换时
  // 也得留着，否则翻到那一页就回不来（看不到前面的审批卡了）。
  const pagerNode =
    single && visible.length > 1 ? (
      <div className="approval-dock-pager" role="group" aria-label={t("approval.dock.pager.aria")}>
        <button type="button" aria-label={t("approval.dock.pager.prev")} onClick={() => turnPage(-1)}>
          ‹
        </button>
        <span>
          {pageIdx + 1} / {visible.length}
        </span>
        <button type="button" aria-label={t("approval.dock.pager.next")} onClick={() => turnPage(1)}>
          ›
        </button>
      </div>
    ) : null;

  const toggleArgs = (callId: string) =>
    setExpandedArgs((prev) => {
      const next = new Set(prev);
      if (next.has(callId)) next.delete(callId);
      else next.add(callId);
      return next;
    });

  const startDrag = (e: ReactPointerEvent<HTMLElement>, box: HTMLElement | null, id: string) => {
    if (e.button !== 0 || !box) return;
    const rect = box.getBoundingClientRect();
    grab.current = { id, dx: e.clientX - rect.left, dy: e.clientY - rect.top, w: rect.width, h: rect.height };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const g = grab.current;
    if (!g) return;
    const next = clampPos(e.clientX - g.dx, e.clientY - g.dy, g.w, g.h);
    // 只挪被按住的那一张：其余卡继续待在栈里自己的位置。
    if (g.id === PILL_ID) setPillPos(next);
    else setCardPos((prev) => ({ ...prev, [g.id]: next }));
  };

  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (!grab.current) return;
    grab.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  /**
   * 非审批三类：内容直接复用各自卡片（它们自带标题行与整段交互），坞只补外壳、来源会话和 ✕。
   * 把三类卡的按钮逻辑在坞里再写一遍，只会跟流内那份逐渐走偏。
   */
  const renderGenericCard = (item: PendingCard, callId: string, cardAt: Vec | undefined) => {
    const locateBtn = (
      <button
        type="button"
        className="approval-dock-link"
        title={t("approval.dock.locate.title")}
        onClick={() => onLocate(callId, item.sessionRootRunId)}
      >
        {t("approval.dock.locate")}
      </button>
    );
    return (
    <div
      key={callId}
      className={`approval-dock-card approval-dock-card--embed${cardAt ? " is-floating" : ""}`}
      style={cardAt ? { left: cardAt.x, top: cardAt.y } : undefined}
      role="alertdialog"
      aria-label={t("approval.dock.aria")}
      title={t("approval.dock.drag.title")}
      onPointerDown={(e) => {
        // 卡上的按钮/输入框优先；其余空白处按住就能挪。问答卡的选项是 role=option 的 div,
        // 漏掉它就会被当成拖拽把手：pointer capture 一抓，随后的 click 落到卡片容器上，
        // 「其它」那一行永远选不中，输入框自然也就出不来。
        if ((e.target as HTMLElement).closest("button, a, input, textarea, select, label, [role='option'], [role='listbox'], [role='textbox']")) return;
        startDrag(e, e.currentTarget, callId);
      }}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() =>
        setCardPos((prev) => {
          if (!(callId in prev)) return prev;
          const next = { ...prev };
          delete next[callId];
          return next;
        })
      }
    >
      <div className="approval-dock-main approval-dock-main--embed">
        {dockStyle === "stack" ? (
          item.sessionTitle ? (
            <div className="approval-dock-source" title={t("approval.dock.source.title")}>
              {t("approval.dock.source", { title: item.sessionTitle })}
            </div>
          ) : null
        ) : (
          // 玻璃 / 一次一张：入口统一收到卡片顶行右侧，和审批卡落在同一个位置。
          <div className="approval-dock-chiprow">
            {item.sessionTitle ? (
              <span className="approval-dock-source" title={t("approval.dock.source.title")}>
                {t("approval.dock.source", { title: item.sessionTitle })}
              </span>
            ) : null}
            <span className="approval-dock-spacer" />
            {locateBtn}
          </div>
        )}
        {item.kind === "plan" ? (
          <PlanCard
            runId={item.runId}
            item={item.plan}
            onDecide={onDecidePlan}
            onOpenPlan={onOpenPlan}
          />
        ) : item.kind === "questions" ? (
          <QuestionsCard runId={item.runId} item={item.item} onDecide={onDecideQuestions} />
        ) : (
          // 模式切换只有 harness 形态：它的样式全在 `.activity-stream` 作用域里，
          // 坞不在那个作用域下，这里补一层（Composer 的 dock 同理）。
          <div className="activity-stream">
            <ModeSwitchCard runId={item.runId} item={item.item} onDecide={onDecideModeSwitch} />
          </div>
        )}
        {dockStyle === "stack" ? <div className="approval-dock-foot">{locateBtn}</div> : null}
        {pagerNode}
      </div>
      {dockStyle === "glass" ? null : (
        <DockWindowButtons onMinimize={() => setCollapsed(true)} onClose={() => setDismissed(true)} />
      )}
    </div>
    );
  };

  if (collapsed) {
    return (
      <button
        type="button"
        className={`approval-dock-pill${dragging ? " is-dragging" : ""}`}
        style={pillPos ? { left: pillPos.x, top: pillPos.y, right: "auto", bottom: "auto" } : undefined}
        title={t(hasApproval ? "approval.dock.pill" : "approval.dock.pillPending")}
        onPointerDown={(e) => {
          // 胶囊本身是按钮：没移动就当点击（展开），动了就是拖动（抑制 click）。
          grabbed.current = false;
          startDrag(e, e.currentTarget, PILL_ID);
        }}
        onPointerMove={(e) => {
          if (grab.current) grabbed.current = true;
          moveDrag(e);
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setPillPos(null)}
        onClick={() => {
          if (grabbed.current) {
            grabbed.current = false;
            return;
          }
          setCollapsed(false);
        }}
      >
        <Icon name={hasApproval ? "warning" : "message"} size={12} />
        <span className="approval-dock-pill-n">{visible.length}</span>
      </button>
    );
  }

  return (
    <div
      ref={dockRef}
      className={`approval-dock approval-dock--${dockStyle}${dragging ? " is-dragging" : ""}`}
      role="region"
      aria-label={t("approval.dock.aria")}
      aria-live="polite"
    >
      {dockStyle === "glass" && primary && primary.kind === "approval" ? (
        <div className="approval-dock-panel-foot">
          <button
            type="button"
            className="approval-dock-panel-all"
            title={t("approval.allowAll.title")}
            onClick={() => settle(primary, "allowAll")}
          >
            {t("approval.allowAll")}
          </button>
        </div>
      ) : null}
      {shown.map((item) => {
        const callId = attentionCallId(item);
        if (item.kind !== "approval") return renderGenericCard(item, callId, cardPos[callId]);
        const { approval } = item;
        // 本地刚点的判定优先，其次才是 daemon 已经落库的判定（别的入口允许/超时拒绝也走这里）。
        const decision = settling.get(approval.callId) ?? (approval.decision === "pending" ? undefined : approval.decision);
        const summary = argsSummaryOf(approval);
        const open = expandedArgs.has(approval.callId);
        const cardAt = cardPos[approval.callId];
        const blurb = harnessApprovalBlurb(approval.reason, t);
        const model = buildApprovalHarnessModel(approval, t);
        const verdict = decision === "denied" ? "denied" : "allowed";
        // 三套外观共用这几块：只换排列，不换内容，免得同一张卡的文案在两种外观下跑偏。
        const titleNode = (
          <span className="approval-dock-title" title={model.metaTitle ?? model.path ?? model.name}>
            {model.verb ? <span className="approval-dock-verb">{model.verb}</span> : null}
            <b>{model.name}</b>
          </span>
        );
        const sourceNode = item.sessionTitle ? (
          <div className="approval-dock-source" title={t("approval.dock.source.title")}>
            {t("approval.dock.source", { title: item.sessionTitle })}
          </div>
        ) : null;
        const targetNode =
          summary === "" ? null : (
            <button
              type="button"
              className={`approval-dock-target${open ? " is-open" : ""}`}
              title={t(open ? "approval.dock.collapseArgs" : "approval.dock.expandArgs")}
              onClick={() => toggleArgs(approval.callId)}
            >
              {open ? approval.argumentsJson : summary}
            </button>
          );
        const metaNode =
          model.path && model.path !== summary ? (
            <div className="approval-dock-meta" title={model.path}>
              {model.path}
            </div>
          ) : null;
        const timerNode = decision ? (
          <span className={`approval-dock-verdict approval-dock-verdict--${verdict}`}>
            {t(verdict === "denied" ? "approval.denied" : "approval.allowed")}
          </span>
        ) : (
          <span className="approval-dock-timer">
            <ApprovalCountdown timeoutSecs={approval.timeoutSecs} />
          </span>
        );
        const locateNode = (
          <button
            type="button"
            className="approval-dock-link"
            title={t("approval.dock.locate.title")}
            onClick={() => onLocate(approval.callId, item.sessionRootRunId)}
          >
            {t("approval.dock.locate")}
          </button>
        );
        const allowAllNode = (
          <button
            type="button"
            className="approval-dock-btn approval-dock-btn--text"
            title={t("approval.allowAll.title")}
            onClick={() => settle(item, "allowAll")}
          >
            {t("approval.allowAll")}
          </button>
        );
        return (
          <div
            key={approval.callId}
            className={`approval-dock-card${SEVERE.has(approval.risk ?? "") ? " approval-dock-card--high" : ""}${
              decision ? " is-decided" : ""
            }${cardAt ? " is-floating" : ""}`}
            style={cardAt ? { left: cardAt.x, top: cardAt.y } : undefined}
            role="alertdialog"
            aria-label={t("approval.aria")}
            title={t("approval.dock.drag.title")}
            onPointerDown={(e) => {
              // 卡上除了按钮/参数展开区以外都是拖拽面：按住空白处就能挪整个浮窗。
              if ((e.target as HTMLElement).closest("button, a, input, textarea, select, label, [role='option'], [role='listbox'], [role='textbox']")) return;
              startDrag(e, e.currentTarget, approval.callId);
            }}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onDoubleClick={() =>
              setCardPos((prev) => {
                const next = { ...prev };
                delete next[approval.callId];
                return next;
              })
            }
          >
            {dockStyle === "stack" ? (
              <span className="approval-dock-icon" aria-hidden>
                !
              </span>
            ) : null}
            <div className="approval-dock-main">
              {dockStyle === "glass" ? (
                <>
                  <div className="approval-dock-head">
                    <span className="approval-dock-chip">{model.tagLabel}</span>
                    {titleNode}
                    {item.sessionTitle ? (
                      <span className="approval-dock-headsrc" title={t("approval.dock.source.title")}>
                        {item.sessionTitle}
                      </span>
                    ) : null}
                    {timerNode}
                    {decision ? null : (
                      <span className="approval-dock-seg" role="group" aria-label={t("approval.aria")}>
                        <button
                          type="button"
                          className="approval-dock-seg-btn"
                          onClick={() => settle(item, "deny")}
                        >
                          {t("approval.deny")}
                        </button>
                        <button
                          type="button"
                          className="approval-dock-seg-btn approval-dock-seg-btn--allow"
                          onClick={() => settle(item, "allow")}
                        >
                          {t("approval.allow")}
                        </button>
                      </span>
                    )}
                  </div>
                  <div className="approval-dock-reasonrow">
                    {blurb ? <span className="approval-dock-reason">{blurb}</span> : <span />}
                    {locateNode}
                  </div>
                </>
              ) : dockStyle === "single" ? (
                <>
                  <div className="approval-dock-chiprow">
                    <span className="approval-dock-chip">{model.tagLabel}</span>
                    {item.sessionTitle ? (
                      <span className="approval-dock-source" title={t("approval.dock.source.title")}>
                        {t("approval.dock.source", { title: item.sessionTitle })}
                      </span>
                    ) : null}
                    <span className="approval-dock-spacer" />
                    {timerNode}
                    {locateNode}
                  </div>
                  <div className="approval-dock-bigtitle" title={model.metaTitle ?? model.path ?? model.name}>
                    {model.verb ? <span className="approval-dock-verb">{model.verb}</span> : null}
                    <b>{model.name}</b>
                  </div>
                  {blurb ? <div className="approval-dock-bigsub">{blurb}</div> : null}
                  {metaNode}
                  {decision ? null : (
                    <div className="approval-dock-bigbtns">
                      <button type="button" className="approval-dock-bigbtn" onClick={() => settle(item, "deny")}>
                        {t("approval.deny")}
                      </button>
                      <button
                        type="button"
                        className="approval-dock-bigbtn approval-dock-bigbtn--allow"
                        onClick={() => settle(item, "allow")}
                      >
                        {t("approval.allow")}
                      </button>
                    </div>
                  )}
                  {pagerNode}
                  {decision || visible.length < 2 ? null : (
                    <button
                      type="button"
                      className="approval-dock-bigall"
                      title={t("approval.allowAll.title")}
                      onClick={() => settle(item, "allowAll")}
                    >
                      {t("approval.allowAll")}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <div className="approval-dock-head">
                    <span className="approval-dock-chip">{model.tagLabel}</span>
                    {titleNode}
                    {timerNode}
                  </div>
                  {sourceNode}
                  {targetNode}
                  {metaNode}
                  {blurb ? <div className="approval-dock-reason">{blurb}</div> : null}
                  {decision ? null : (
                    <div className="approval-dock-foot">
                      <button
                        type="button"
                        className="approval-dock-btn approval-dock-btn--primary"
                        onClick={() => settle(item, "allow")}
                      >
                        {t("approval.allow")}
                      </button>
                      <button type="button" className="approval-dock-btn" onClick={() => settle(item, "deny")}>
                        {t("approval.deny")}
                      </button>
                      {allowAllNode}
                      <span className="approval-dock-spacer" />
                      {locateNode}
                    </div>
                  )}
                </>
              )}
            </div>
            {dockStyle === "glass" ? null : <DockWindowButtons onMinimize={() => setCollapsed(true)} onClose={() => setDismissed(true)} />}
          </div>
        );
      })}
      {rest.length > 0 ? (
        <div className="approval-dock-rest" aria-label={t("approval.dock.aria")}>
          {rest.map((item) => {
            const model = attentionRowModel(item, t);
            const callId = attentionCallId(item);
            return (
              <button
                key={callId}
                type="button"
                className="approval-dock-row"
                onClick={() => setFocusId(callId)}
              >
                <span
                  className={`approval-dock-row-dot${model.severe ? " is-severe" : ""}`}
                  aria-hidden
                />
                <span className="approval-dock-row-body">
                  <span className="approval-dock-chip">{model.tag}</span>
                  <span className="approval-dock-row-name">{model.name}</span>
                  <span className="approval-dock-row-timer">
                    <ApprovalCountdown timeoutSecs={model.timeoutSecs} />
                  </span>
                </span>
                <span className="approval-dock-row-chev" aria-hidden>
                  ›
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {dockStyle === "glass" ? (
        <div className="approval-dock-panel-hd">
          <Icon name="warning" size={12} />
          <span className="approval-dock-panel-ttl">{t("approval.dock.panelTitle")}</span>
          <span className="approval-dock-panel-n">{visible.length}</span>
          <span className="approval-dock-spacer" />
          <DockWindowButtons onMinimize={() => setCollapsed(true)} onClose={() => setDismissed(true)} />
        </div>
      ) : null}
    </div>
  );
}
