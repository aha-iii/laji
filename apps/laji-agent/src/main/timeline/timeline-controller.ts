// Owns everything about "which session is on screen and what is on its timeline".
//
// Extracted from the session controller so the timeline has one home instead of being spread
// across a 3000-line class. The controller above it keeps run execution, approvals,
// checkpoints and diffs; it reads and mutates timelines only through this object.
//
// Layering and the invariants that hold it together are documented in ./contract.ts. The two
// that matter most here:
//
//   1. `activate()` rebuilds from the daemon event log via `SessionLoader`. There is no "the cache
//      looks complete, skip the replay" path — that shortcut is what made a stale disk cache
//      become what the user saw. The one exception is a session whose turn is still running here,
//      which we are already streaming and so cannot be behind; see `activateInner`.
//   2. `postFrame()` is the single place that pushes timeline state to the renderer, and it
//      derives the conversation and the view from the same frame value. Callers cannot ship a
//      phase that disagrees with the rows.

import type { DaemonClient } from "@laji/client-core/daemon/client";
import { describeError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { CrossSessionAttention, HostToWebview } from "@laji/client-core/shared/messages";
import type { ApprovalInfo, ConversationState, ModeSwitchItem, PlanItem, QuestionsItem, RunView, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import {
  activeRun,
  normalizeConversationState,
  pendingApprovals,
  pendingModeSwitches,
  pendingPlans,
  pendingQuestions,
} from "@laji/client-core/shared/reducer";
import type { ConversationAction } from "@laji/client-core/shared/reducer";

import { SIDEBAR_DRAFT_RUN_ID_PREFIX, workspaceKey } from "../../shared/run-list";
import type { SessionView } from "../../shared/session-view";
import {
  buildSnapshotWithPages,
  IPC_SNAPSHOT_MAX_BYTES,
  IPC_SNAPSHOT_MAX_ITEMS_PER_RUN,
  IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
  IPC_SNAPSHOT_WARN_BYTES,
  snapshotPayloadJson,
} from "../session-projection";
import {
  draftFrame,
  errorFrame,
  loadingFrame,
  readyFrame,
  type SessionFrame,
} from "./contract";
import { SessionLoader, SessionNotFoundError } from "./session-loader";
import { SessionRegistry, type SessionEntry } from "./session-registry";
import { TimelineCacheStore, TimelineCacheWriter } from "./timeline-cache";

export interface TimelineHost {
  post(msg: HostToWebview): void;
}

/**
 * How long an identical frame stays dedupable. Long enough to cover a re-activation or a settle
 * that re-posts the same timeline (the 2026-10-13 repeats are 0.5–3 s apart), short enough that a
 * stale key can never swallow a later frame that merely happens to match it.
 */
const DUPLICATE_FRAME_WINDOW_MS = 5_000;

/**
 * How often a run of swallowed frames is summarised. Per-frame `info` lines are what made the log
 * itself part of the cost: 20 550 of them over 30 hours, each one a multi-MB frame's worth of noise.
 */
const SKIPPED_FRAME_LOG_MS = 1_000;

/** 单会话里的待办（不含来源会话字段；来源由 `crossAttention` 逐条补上）。 */
type AttentionPayload =
  | { kind: "approval"; runId: string; approval: ApprovalInfo }
  | { kind: "plan"; runId: string; plan: PlanItem }
  | { kind: "questions"; runId: string; item: QuestionsItem }
  | { kind: "modeSwitch"; runId: string; item: ModeSwitchItem };

export interface TimelineDefaults {
  mode: UiMode;
  modelId: string | null;
}

export interface TimelineControllerDeps {
  host: TimelineHost;
  log: Logger;
  ensureClient: () => Promise<DaemonClient>;
  /** Composer defaults for a session with no remembered mode/model. */
  defaults: () => TimelineDefaults;
  cache?: TimelineCacheStore | null;
  /**
   * Whether the renderer will pull a turn a frame left unread (settings → 对话 → 懒加载历史).
   * Off means a byte-budgeted frame has no way back to that turn, so the budget is skipped.
   */
  lazyHistory?: () => boolean;
  /**
   * Turns a frame had to leave unread (see `buildSnapshotWithPages`). The host owns the deferred
   * list, so only it can make them reachable again.
   */
  onFrameRunsDropped?: (sessionRootRunId: string | null, runIds: readonly string[]) => void;
  /**
   * A session was focused without a rebuild (the "turn still running" fast path below). The host
   * re-sends that session's deferred list here.
   *
   * The renderer prunes deferred ids against the conversation each frame adopts, and switching away
   * from a session leaves that set empty. The fast path skips `onLoaded`, so without this re-send
   * every deferred turn reads as "rows on the way" — placeholders that stay up forever, because
   * nothing was ever asked to load them.
   */
  onSessionFocused?: (sessionRootRunId: string) => void;
}

export class TimelineController {
  private readonly registry = new SessionRegistry();
  private readonly loader: SessionLoader;
  private readonly cacheWriter: TimelineCacheWriter | null;
  private readonly cache: TimelineCacheStore | null;

  /** Blank composer identity while no session is focused. */
  private draftId: string = makeDraftId();
  /**
   * `continueFrom`: the draft composer is anchored to a finished run, so the next turn joins
   * that thread. Held here because a draft has no registry entry to carry it.
   */
  private draftParentRunId: string | null = null;
  /** Last frame handed to `postFrame`; the renderer mirror. */
  private lastView: SessionView = viewFromFrame(draftFrame(makeDraftId()));
  /**
   * 会话引用 → 那份时间线的待审批。conversation 是不可变值，每帧只在 focused 会话真正变时
   * 才会重算，没变的那些会话直接命中——否则每次流式帧都要把 32 个会话重新扫一遍。
   */
  private readonly crossPendingCache = new WeakMap<ConversationState, AttentionPayload[]>();

  /**
   * Serialized twin of the last page-less frame plus when it went out, for the duplicate guard in
   * `postFrame`. A refresh or a re-activation re-posts the frame the renderer already holds, and
   * each copy costs a full serialize + structured clone: the 2026-10-13 log has one 5.95 MB frame
   * posted 5 times and an 8.07 MB one 4 times, and a single 7000-row commit costs the renderer
   * ~1.3 s, so the repeats are expensive and change nothing.
   */
  private lastPostedFrame: {
    json: string;
    viewJson: string;
    parentRunId: string | null;
    /** 全局待审批签名：后台会话的审批变了，这帧就不算重复。 */
    crossJson: string;
    at: number;
  } | null = null;
  /**
   * Cheap content fingerprint of the last frame that went out, and when.
   *
   * The guard above only fires *after* a full `JSON.stringify` of the conversation, and it is
   * skipped outright whenever the frame carries pages — which is every large session. The
   * 2026-11-02/03 log shows the cost of that hole: 20 550 `postFrame` calls, 12 of them deduped,
   * frames of 1.4–1.9 MB at up to 50/s. This fingerprint is O(runs) and decides before any
   * serialization happens.
   */
  private lastFrameStamp: string | null = null;
  private lastFrameStampAt = 0;
  /**
   * 每一轮「上次实际发出去的行摘要」。相等就意味着渲染端已经握着这批行，这帧不必再背一次。
   *
   * 与 `lastFrameStamp` 同样是 O(runs) 的。区别在于它记的是**渲染端已收到什么**，
   * 因此 `init`（渲染端被重置）必须把它清掉，否则下一帧会少发一整会话的行 —— 白屏。
   */
  private sentRunShapes = new Map<string, string>();
  /** Identical frames swallowed since the last summary line; see `noteSkippedFrame`. */
  private skippedFrames = 0;
  private skippedFramesAt = 0;
  /** Increments per activation so a slow load can tell it was superseded. */
  private activationSeq = 0;
  private inFlightActivation: Promise<void> | null = null;

  constructor(private readonly deps: TimelineControllerDeps) {
    this.loader = new SessionLoader(deps.log);
    this.cache = deps.cache ?? null;
    this.cacheWriter = this.cache ? new TimelineCacheWriter(this.cache, deps.log) : null;
  }

  // ------------------------------------------------------------------ reads

  get focusedSessionRoot(): string | null {
    return this.registry.focused;
  }

  get view(): SessionView {
    return this.lastView;
  }

  /** Timeline of the focused session; empty while drafting. */
  get conversation(): ConversationState {
    return this.registry.focusedEntry()?.conversation ?? EMPTY_CONVERSATION;
  }

  get parentRunId(): string | null {
    const entry = this.registry.focusedEntry();
    return entry ? entry.parentRunId : this.draftParentRunId;
  }

  set parentRunId(next: string | null) {
    const entry = this.registry.focusedEntry();
    if (entry) entry.parentRunId = next;
    else this.draftParentRunId = next;
  }

  sessionRootForRun(runId: string): string | null {
    return this.registry.sessionRootForRun(runId);
  }

  /** Timeline that owns `runId`, wherever it lives (background sessions included). */
  conversationForRun(runId: string): { sessionRootRunId: string | null; conversation: ConversationState } {
    const root = this.registry.sessionRootForRun(runId);
    if (root === null) return { sessionRootRunId: null, conversation: EMPTY_CONVERSATION };
    return { sessionRootRunId: root, conversation: this.registry.get(root)?.conversation ?? EMPTY_CONVERSATION };
  }

  entryForRun(runId: string): SessionEntry | null {
    const root = this.registry.sessionRootForRun(runId);
    return root === null ? null : this.registry.get(root);
  }

  get(sessionRootRunId: string): SessionEntry | null {
    return this.registry.get(sessionRootRunId);
  }

  anyActiveRun(): boolean {
    return this.registry.anyActiveRun();
  }

  liveSessionRoot(): string | null {
    return this.registry.liveSessionRoot();
  }

  sessionEntries(): SessionEntry[] {
    return this.registry.all();
  }

  /** Await the activation in flight so a send does not race a session switch. */
  async settle(): Promise<void> {
    const pending = this.inFlightActivation;
    if (pending) await pending.catch(() => undefined);
  }

  // ---------------------------------------------------------------- drafting

  /**
   * Show the blank composer. This is the only path that clears the pane, and it is always
   * user-initiated (new task / workspace with no selection), so it carries `forceSessionReset`.
   */
  openDraft(draftId?: string, opts: { parentRunId?: string | null; post?: boolean } = {}): SessionFrame {
    this.activationSeq += 1;
    this.registry.focus(null);
    this.draftId =
      draftId?.startsWith(SIDEBAR_DRAFT_RUN_ID_PREFIX) === true ? draftId : makeDraftId();
    this.draftParentRunId = opts.parentRunId ?? null;
    const frame: SessionFrame = { ...draftFrame(this.draftId), parentRunId: this.draftParentRunId };
    if (opts.post !== false) {
      this.postFrame(frame, { resetSession: true, forceSessionReset: true });
    }
    return frame;
  }

  get currentDraftId(): string {
    return this.draftId;
  }

  // -------------------------------------------------------------- activation

  /**
   * Focus a session and rebuild it from the daemon.
   *
   * Sequence: focus + `loading` frame (optionally painted from disk cache so the pane is not
   * blank) → `SessionLoader` builds the turn skeleton from daemon rows → `ready` frame → the
   * caller opens `StreamRun(runId, 0)` for every run in `streamRunIds` via `onLoaded`, which
   * appends persisted history and live events through the normal event path.
   */
  async activate(
    anchorRunId: string,
    workspaceRoot: string,
    opts: {
      onLoaded?: (entry: SessionEntry, streamRunIds: string[], client: DaemonClient) => Promise<void>;
      /** Skip the immediate frame; the caller posts one itself (e.g. bundled into `init`). */
      deferFrame?: boolean;
    } = {},
  ): Promise<void> {
    const seq = (this.activationSeq += 1);
    const work = this.activateInner(seq, anchorRunId, workspaceRoot, opts);
    this.inFlightActivation = work;
    try {
      await work;
    } finally {
      if (this.inFlightActivation === work) this.inFlightActivation = null;
    }
  }

  private async activateInner(
    seq: number,
    anchorRunId: string,
    workspaceRoot: string,
    opts: {
      onLoaded?: (entry: SessionEntry, streamRunIds: string[], client: DaemonClient) => Promise<void>;
      deferFrame?: boolean;
    },
  ): Promise<void> {
    const defaults = this.deps.defaults();
    const known = this.registry.get(anchorRunId);

    // Returning to a session whose turn is still running: show what we have instead of rebuilding.
    // We hold an open `StreamRun` for that turn, so this entry is current with `run_events` by
    // construction, and a rebuild would drop its items until the replay caught up — a visible
    // flicker on the most common path (checking on a background task).
    //
    // Idle sessions are always re-read. Unlike Codex, whose rollout file has a single writer, this
    // daemon serves several clients, so an idle in-memory session can legitimately be stale.
    // Cache-painted entries never qualify: they are not truth and must be replaced.
    if (known && known.loadState === "ready" && !known.fromCache && activeRun(known.conversation) !== null) {
      this.registry.focus(known.sessionRootRunId);
      if (!opts.deferFrame) this.postEntry(known, "ready");
      // The frame above re-establishes the conversation, but not which of its empty turns are
      // deferred vs. still loading. See `onSessionFocused`.
      this.deps.onSessionFocused?.(known.sessionRootRunId);
      return;
    }

    this.registry.focus(anchorRunId);
    if (!opts.deferFrame) this.postFrame(loadingFrame(anchorRunId), {});
    // 缓存帧必须**先**上屏，而且要在 daemon 的种子帧之前：种子帧每轮都没有行，它一到屏幕上就是
    // 空历史（实测它的首次读只要十几毫秒，而缓存要等一次读盘，竞速必输）。因此这里等它读完、
    // 先画出历史，再让种子帧进来；种子帧覆盖后还要再贴一次（见下方 repaint）。
    const cachedRows = await this.paintFromCache(seq, anchorRunId, workspaceRoot, defaults, {
      deferFrame: opts.deferFrame === true,
    });

    let client: DaemonClient;
    try {
      client = await this.deps.ensureClient();
    } catch (e) {
      this.failActivation(seq, anchorRunId, describeError(e));
      throw e;
    }

    let loaded;
    try {
      loaded = await this.loader.load(client, anchorRunId);
    } catch (e) {
      const message =
        e instanceof SessionNotFoundError
          ? `会话 ${anchorRunId} 在 daemon 中不存在`
          : describeError(e);
      this.failActivation(seq, anchorRunId, message);
      throw e;
    }

    // The chain may resolve to a different root than the anchor (sub-agent / follow-up click).
    if (this.isSuperseded(seq)) {
      // Keep the rebuilt rows — they are truth — but do not steal the pane the user moved to.
      this.registry.commitDaemonLoad(loaded.sessionRootRunId, loaded.workspaceRoot, loaded, defaults);
      this.deps.log.info(`activate ${anchorRunId}: superseded before frame; timeline retained, pane untouched`);
      return;
    }

    const entry = this.registry.commitDaemonLoad(
      loaded.sessionRootRunId,
      loaded.workspaceRoot,
      loaded,
      defaults,
    );
    this.registry.focus(loaded.sessionRootRunId);
    this.scheduleCacheWrite(entry);

    // Frame first, streams second. `StreamRun` events reach the renderer as incremental
    // `runEvent` messages, which it can only apply to runs the snapshot already told it about.
    this.postEntry(entry, entry.loadState === "ready" ? "ready" : "loading");

    // 种子帧把行清空了，把刚读到的缓存行再贴回去（只补还没有行的轮次）。行仍是乐观首屏，重放
    // 一到就被替换；这是「打开时历史先出现」的最后一道保证。
    if (cachedRows) {
      const repainted = this.registry.paintCache(
        loaded.sessionRootRunId,
        loaded.workspaceRoot,
        cachedRows,
        defaults,
      );
      if (repainted && !opts.deferFrame) {
        this.postEntry(repainted, repainted.loadState === "ready" ? "ready" : "loading");
      }
    }

    if (opts.onLoaded) {
      try {
        await opts.onLoaded(entry, loaded.streamRunIds, client);
      } catch (e) {
        this.deps.log.warn(`activate ${loaded.sessionRootRunId}: stream resume failed: ${describeError(e)}`);
      }
    }
  }

  /** Optimistic disk-cache paint; never applied once real rows exist, never treated as ready. */
  private async paintFromCache(
    seq: number,
    sessionRootRunId: string,
    workspaceRoot: string,
    defaults: TimelineDefaults,
    opts: { deferFrame: boolean },
  ): Promise<ConversationState | null> {
    if (!this.cache) return null;
    const record = await this.cache.read(workspaceKey(workspaceRoot), sessionRootRunId);
    if (!record || this.isSuperseded(seq)) return null;
    if (this.registry.focused !== sessionRootRunId) return null;
    const entry = this.registry.paintCache(
      sessionRootRunId,
      workspaceRoot,
      record.conversation,
      defaults,
    );
    if (entry && !opts.deferFrame) {
      this.postEntry(entry, entry.loadState === "ready" ? "ready" : "loading");
    }
    return record.conversation;
  }

  private failActivation(seq: number, sessionRootRunId: string, message: string): void {
    if (this.isSuperseded(seq)) return;
    const entry = this.registry.get(sessionRootRunId);
    this.registry.markError(sessionRootRunId, message);
    this.postFrame(
      errorFrame(sessionRootRunId, message, {
        conversation: entry?.conversation,
        parentRunId: entry?.parentRunId ?? null,
      }),
      {},
    );
  }

  private isSuperseded(seq: number): boolean {
    return seq !== this.activationSeq;
  }

  /** Drop cached rows for the focused session and rebuild from the daemon. */
  async reconcileFocused(workspaceRoot: string): Promise<void> {
    const root = this.registry.focused;
    if (root === null) return;
    if (this.cache) await this.cache.delete(workspaceKey(workspaceRoot), root);
    this.registry.delete(root);
    await this.activate(root, workspaceRoot);
  }

  // -------------------------------------------------------------- mutations

  /**
   * A run was created in this process. When the composer was on a draft the run becomes a new
   * session root; otherwise it joins the focused session as a follow-up or parallel branch.
   */
  commitCreatedRun(
    runId: string,
    workspaceRoot: string,
    action: ConversationAction & { type: "runCreated" },
  ): SessionEntry {
    const focused = this.registry.focusedEntry();
    const defaults = this.deps.defaults();
    const root = focused?.sessionRootRunId ?? runId;
    const entry = this.registry.ensure(root, workspaceRoot, defaults);
    this.registry.attachRun(runId, root);
    this.registry.focus(root);
    this.registry.applyRunAction(runId, action);
    this.scheduleCacheWrite(entry);
    return entry;
  }

  /** Attach a run whose owning session is known (sub-agent child, plan continuation). */
  attachRun(runId: string, sessionRootRunId: string): void {
    this.registry.attachRun(runId, sessionRootRunId);
  }

  /**
   * Synchronously focus a session as `loading`, without any daemon call, so a frame built right
   * after this (typically bundled into `init`) already names the session being opened. Posting a
   * draft frame there instead is what used to bounce the user to the home pane on startup.
   */
  beginRestore(sessionRootRunId: string, workspaceRoot: string): void {
    this.registry.ensure(sessionRootRunId, workspaceRoot, this.deps.defaults());
    this.registry.focus(sessionRootRunId);
  }

  /** Focus a session already materialized in this process; posts its frame unless deferred. */
  focusExisting(sessionRootRunId: string, opts: { post?: boolean } = {}): boolean {
    const entry = this.registry.get(sessionRootRunId);
    if (!entry) return false;
    this.activationSeq += 1;
    this.registry.focus(sessionRootRunId);
    if (opts.post !== false) this.postEntry(entry, entry.loadState === "error" ? "loading" : "ready");
    return true;
  }

  /**
   * Install a timeline that has no daemon event log behind it (Workbench demo fixtures). Marked
   * `daemon` origin because it is complete by construction — there is nothing to replay later.
   */
  installFixtureSession(
    sessionRootRunId: string,
    workspaceRoot: string,
    conversation: ConversationState,
    parentRunId: string | null,
  ): SessionEntry {
    this.activationSeq += 1;
    const entry = this.registry.commitDaemonLoad(
      sessionRootRunId,
      workspaceRoot,
      { conversation, parentRunId },
      this.deps.defaults(),
    );
    this.registry.focus(sessionRootRunId);
    this.postEntry(entry, "ready");
    return entry;
  }

  /**
   * Append a reducer action to the session owning `runId`. Returns null when the run maps to no
   * session — the caller buffers the event and resolves ownership rather than guessing.
   */
  applyRunAction(runId: string, action: ConversationAction): { entry: SessionEntry; focused: boolean } | null {
    const entry = this.registry.applyRunAction(runId, action);
    if (!entry) return null;
    this.scheduleCacheWrite(entry);
    const focused = entry.sessionRootRunId === this.registry.focused;
    // 后台会话的待办变化不会产生 focused 帧，但待办坞没理由跟着一起瞎：签名变了就补一帧。
    // focused 为空（草稿/首页）时不补：postFocused 会发带 forceSessionReset 的草稿帧。
    if (!focused && this.registry.focusedEntry() !== null) {
      if (JSON.stringify(this.crossAttention()) !== (this.lastPostedFrame?.crossJson ?? null)) {
        this.postFocused();
      }
    }
    return { entry, focused };
  }

  /**
   * 所有保留会话里的待回应卡片（审批 / 计划 / 提问 / 模式切换），含非 focused 的。
   *
   * 帧只推 focused，但待办坞看的是**全部**会话：registry 里另外那些会话也可能卡在等一个决定，
   * 切走之后就再也看不见——那条 run 于是停在原地等一个永远不会来的回应。
   *
   * 这四类共用一帧字段是故意的：它们分四个落点时用户必然漏看（计划在 Composer 上沿、模式切换
   * 只在流内、提问不在全景），而「必须回答才能继续」这个性质完全一样。
   */
  crossAttention(): CrossSessionAttention[] {
    const out: CrossSessionAttention[] = [];
    for (const entry of this.registry.all()) {
      let items = this.crossPendingCache.get(entry.conversation);
      if (items === undefined) {
        items = [
          ...pendingApprovals(entry.conversation).map(
            (p): AttentionPayload => ({ kind: "approval", runId: p.runId, approval: p.approval }),
          ),
          ...pendingPlans(entry.conversation).map((p): AttentionPayload => ({ kind: "plan", runId: p.runId, plan: p.plan })),
          ...pendingQuestions(entry.conversation).map(
            (p): AttentionPayload => ({ kind: "questions", runId: p.runId, item: p.item }),
          ),
          ...pendingModeSwitches(entry.conversation).map(
            (p): AttentionPayload => ({ kind: "modeSwitch", runId: p.runId, item: p.item }),
          ),
        ];
        this.crossPendingCache.set(entry.conversation, items);
      }
      if (items.length === 0) continue;
      const root = entry.conversation.runs.find((r) => r.runId === entry.sessionRootRunId);
      const sessionTitle = root?.prompt ?? entry.conversation.runs[0]?.prompt ?? null;
      for (const item of items) {
        out.push({ ...item, sessionRootRunId: entry.sessionRootRunId, sessionTitle });
      }
    }
    return out;
  }

  /** Replace the focused timeline wholesale (share/export flows and tests). */
  setFocusedConversation(conversation: ConversationState): void {
    const entry = this.registry.focusedEntry();
    if (!entry) return;
    entry.conversation = normalizeConversationState(conversation);
    this.scheduleCacheWrite(entry);
  }

  setSessionComposerState(sessionRootRunId: string, patch: { mode?: UiMode; modelId?: string | null }): void {
    const entry = this.registry.get(sessionRootRunId);
    if (!entry) return;
    if (patch.mode !== undefined) entry.mode = patch.mode;
    if (patch.modelId !== undefined) entry.modelId = patch.modelId;
  }

  deleteSession(sessionRootRunId: string, workspaceRoot: string): void {
    this.registry.delete(sessionRootRunId);
    if (this.cache) void this.cache.delete(workspaceKey(workspaceRoot), sessionRootRunId);
  }

  deleteWorkspaceSessions(matches: (workspaceRoot: string) => boolean): void {
    this.registry.deleteWorkspace(matches);
  }

  dispose(): void {
    this.cacheWriter?.dispose();
  }

  // ------------------------------------------------------------------ frames

  /** Push the focused session as a frame; the single exit for timeline state. */
  postFocused(opts: { resetSession?: boolean } = {}): void {
    const entry = this.registry.focusedEntry();
    if (!entry) {
      this.postFrame(draftFrame(this.draftId), { resetSession: true, forceSessionReset: true });
      return;
    }
    this.postEntry(entry, entry.loadState === "ready" ? "ready" : "loading", opts);
  }

  /** Frame for the focused session without posting; used to bundle into `init`. */
  focusedFrame(): SessionFrame {
    const entry = this.registry.focusedEntry();
    if (!entry) return { ...draftFrame(this.draftId), parentRunId: this.draftParentRunId };
    return this.frameFor(entry, entry.loadState === "ready" ? "ready" : "loading");
  }

  private frameFor(entry: SessionEntry, want: "ready" | "loading"): SessionFrame {
    if (entry.loadState === "error" && entry.error !== null) {
      return errorFrame(entry.sessionRootRunId, entry.error, {
        conversation: entry.conversation,
        parentRunId: entry.parentRunId,
      });
    }
    if (want === "ready" && !entry.fromCache) {
      // `readyFrame` self-downgrades when the root turn is missing, so an illegal frame cannot
      // be constructed even if `loadState` was set optimistically.
      return readyFrame(entry.sessionRootRunId, entry.conversation, {
        origin: entry.conversation.runs.some((r) => r.replay) ? "daemon" : "live",
        parentRunId: entry.parentRunId,
      });
    }
    return loadingFrame(entry.sessionRootRunId, {
      conversation: entry.conversation,
      origin: entry.fromCache ? "cache" : "daemon",
      parentRunId: entry.parentRunId,
    });
  }

  private postEntry(
    entry: SessionEntry,
    want: "ready" | "loading",
    opts: { resetSession?: boolean } = {},
  ): void {
    this.postFrame(this.frameFor(entry, want), opts);
  }

  /**
   * Serialize one frame to the renderer: conversation and view are derived from the same value,
   * oversized runs are paged, and the payload is fit into `IPC_SNAPSHOT_MAX_BYTES` so a long session
   * cannot blow the IPC message limit. A frame still over the warn threshold after that is a single
   * turn that is itself oversized — the log line is then the honest signal, not a shape we can shrink.
   */
  postFrame(
    frame: SessionFrame,
    opts: { resetSession?: boolean; forceSessionReset?: boolean },
  ): void {
    const lazyOff = this.deps.lazyHistory?.() === false;
    const budget = lazyOff ? Number.POSITIVE_INFINITY : IPC_SNAPSHOT_MAX_BYTES;
    const crossAttention = this.crossAttention();
    const crossJson = JSON.stringify(crossAttention);
    // Decide *before* serializing: a repeat of what the renderer already holds must cost O(runs),
    // not one `JSON.stringify` of a multi-MB conversation (see `frameStamp`).
    const stamp = frameStamp(frame, crossJson, {
      budget,
      maxItems: lazyOff ? Number.POSITIVE_INFINITY : IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
      lazyOff,
      resetSession: opts.resetSession === true,
      forceSessionReset: opts.forceSessionReset === true,
    });
    const stampAt = Date.now();
    if (this.lastFrameStamp === stamp && stampAt - this.lastFrameStampAt <= DUPLICATE_FRAME_WINDOW_MS) {
      this.noteSkippedFrame(stampAt);
      return;
    }
    // 行数据瘦身：渲染端手里已经有一模一样的一批行时，这帧只发结构不发行。
    //
    // 这以前是白付的：桌面路径的合并（`bootstrapFromUntrustedCache`）本就以渲染端已有的投影为准，
    // 所以每帧背的 1.4–1.9 MB 行到了渲染端也是被丢掉。重置类帧（`resetSession`）会让渲染端
    // 丢掉整个时间线，绝不能省。
    const reseed = opts.resetSession === true || opts.forceSessionReset === true;
    // 关掉懒加载时没有回补路径：省掉的行再也没人拉，等于那一轮永久空白。
    const omitted = reseed || lazyOff ? [] : this.runsWithRedundantItems(frame.conversation);
    const omittedSet = new Set(omitted);
    const shipping: ConversationState =
      omitted.length === 0
        ? frame.conversation
        : { runs: frame.conversation.runs.map((r) => (omittedSet.has(r.runId) ? { ...r, items: [] } : r)) };
    // 行数预算必须跟字节预算同一个开关：清空一轮等于把它标成「未读」，而只有 renderer 肯拉取时
    // 才有回补路径（关掉懒加载还清空 = 那一轮永久空白）。
    const { conversation, pages, droppedRunIds } = buildSnapshotWithPages(
      shipping,
      IPC_SNAPSHOT_MAX_ITEMS_PER_RUN,
      undefined,
      budget,
      lazyOff ? Number.POSITIVE_INFINITY : IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
    );
    const json = snapshotPayloadJson(conversation);
    // 复用已有的 json：`snapshotPayloadBytes` 会再把整份会话 stringify 一次，而这里每帧都要走
    // （会话几 MB 时是白白的一次全量序列化，回放期间帧数一多就看得见）。
    const bytes = json === null ? 0 : Buffer.byteLength(json, "utf8");
    // Diagnostic: how many turns and rows a frame actually carries. Enough to tell "rows were
    // never sent" apart from "rows were sent but not painted".
    this.deps.log.info(
      `[timeline] frame bytes=${bytes} runs=${conversation.runs.length} withItems=${conversation.runs.filter((r) => r.items.length > 0).length} items=${conversation.runs.reduce((a, r) => a + r.items.length, 0)} pages=${pages.length} omitted=${omitted.length} origin=${frame.origin ?? "-"}`,
    );
    if (bytes > IPC_SNAPSHOT_WARN_BYTES) {
      this.deps.log.warn(`[timeline] frame ${bytes} bytes exceeds warn threshold ${IPC_SNAPSHOT_WARN_BYTES}`);
    }
    const view = viewFromFrame(frame, conversation);
    this.lastView = view;
    const duplicate = this.isDuplicateFrame(json, view, frame.parentRunId, opts, crossJson);
    this.lastFrameStamp = stamp;
    this.lastFrameStampAt = stampAt;
    if (!duplicate) {
      this.deps.host.post({
        type: "snapshot",
        conversation,
        crossAttention,
        parentRunId: frame.parentRunId,
        resetSession: opts.resetSession ?? false,
        sessionView: view,
        ...(omitted.length > 0 ? { itemsOmitted: omitted } : {}),
        ...(opts.forceSessionReset ? { forceSessionReset: true as const } : {}),
      });
      for (const page of pages) {
        if (omittedSet.has(page.runId)) continue;
        this.deps.host.post({
          type: "timelineRunPage",
          runId: page.runId,
          pageIndex: page.pageIndex,
          totalPages: page.totalPages,
          items: page.items,
          omittedMiddle: page.omittedMiddle,
        });
      }
      // 记下渲染端现在手里会有哪些行：下次摘要相同就只发结构。
      //
      // 必须记「发出去的那份」（`conversation`），不是帧里的那份：字节预算会把超限的轮清成
      // `items: []` + `lastSeq: 0` 收进 `droppedRunIds`，那份行根本没到渲染端。若按帧里的形状记账，
      // 下一帧就会认定「已发过」而把它省掉，渲染端拿到的是一轮 `lastSeq` 非 0 的空轮 —— 既不是
      // 待回放（要 `lastSeq === 0`），也进不了保留分支，deferred 里还会被摘掉，于是永远不回补。
      const dropped = new Set(droppedRunIds);
      for (const r of conversation.runs) {
        if (dropped.has(r.runId)) {
          this.sentRunShapes.delete(r.runId);
          continue;
        }
        if (omittedSet.has(r.runId)) continue;
        if (r.items.length === 0) {
          this.sentRunShapes.delete(r.runId);
          continue;
        }
        this.sentRunShapes.set(r.runId, runShape(r));
      }
      if (this.sentRunShapes.size > frame.conversation.runs.length) {
        const live = new Set(frame.conversation.runs.map((r) => r.runId));
        for (const id of this.sentRunShapes.keys()) {
          if (!live.has(id)) this.sentRunShapes.delete(id);
        }
      }
    }
    // After the frame: the host must be able to see the dropped rows before it decides which turns
    // are deferred, and the renderer prunes deferred ids against the conversation it just adopted.
    // Also runs for a skipped duplicate: the registration is idempotent and must not depend on
    // whether this particular copy happened to be the one that went out.
    if (droppedRunIds.length > 0) {
      this.deps.onFrameRunsDropped?.(frame.sessionRootRunId, droppedRunIds);
    }
  }

  /**
   * 这些轮的行上一帧已经发出去了，这一帧不必再背。
   *
   * 条件很紧：形状（行数 / 事件水位 / 状态 / 终态回执）与上次发出的完全一致，且上次确实发过行。
   * 任一项动了就整轮重发 —— 渲染端只能从帧里拿到行，少发一帧就是少一行。
   */
  private runsWithRedundantItems(conversation: ConversationState): string[] {
    const out: string[] = [];
    for (const r of conversation.runs) {
      if (r.items.length === 0) continue;
      if (this.sentRunShapes.get(r.runId) === runShape(r)) out.push(r.runId);
    }
    return out;
  }

  /**
   * Whether this frame is byte-identical to the one just posted and can be skipped.
   *
   * Deliberately narrow, because swallowing a frame the renderer needs is a blank screen:
   * never for a session reset (the renderer is being told to drop what it holds), and never
   * outside `DUPLICATE_FRAME_WINDOW_MS`. Otherwise identical conversation bytes, view and parent
   * mean the mirror already is this value.
   *
   * Pages no longer block it. They are derived from the same conversation value, so a frame whose
   * bytes repeat also repeats its pages — and the page that mattered already went out with the
   * frame this one duplicates. A renderer that was reloaded in between is handed the *whole*
   * conversation by `init`, and `initMessage()` invalidates this guard so the next frame is sent
   * whole anyway. Before this, `pages > 0` meant "never dedupe", i.e. never for a large session.
   */
  private isDuplicateFrame(
    json: string | null,
    view: SessionView,
    parentRunId: string | null,
    opts: { resetSession?: boolean; forceSessionReset?: boolean },
    crossJson: string,
  ): boolean {
    if (json === null || opts.resetSession || opts.forceSessionReset) {
      this.lastPostedFrame = null;
      return false;
    }
    const viewJson = JSON.stringify(view);
    const now = Date.now();
    const previous = this.lastPostedFrame;
    const duplicate =
      previous !== null &&
      previous.json === json &&
      previous.viewJson === viewJson &&
      previous.parentRunId === parentRunId &&
      previous.crossJson === crossJson &&
      now - previous.at <= DUPLICATE_FRAME_WINDOW_MS;
    this.lastPostedFrame = { json, viewJson, parentRunId, crossJson, at: now };
    if (duplicate) {
      const ms = now - previous.at;
      this.deps.log.info(
        `[timeline] skipped duplicate frame (${Buffer.byteLength(json, "utf8")} bytes, ${ms}ms after the same one)`,
      );
    }
    return duplicate;
  }

  /**
   * Forget what was posted: the renderer is being re-seeded (see `initMessage`), so the next frame
   * must go out in full even if its content is identical to the one before the reload. Same reason
   * `sentRunShapes` goes: those rows are gone from the renderer's side too.
   */
  invalidateFrameDedupe(): void {
    this.lastPostedFrame = null;
    this.lastFrameStamp = null;
    this.sentRunShapes.clear();
  }

  /**
   * Count a swallow, and say so once per second at most.
   *
   * One `info` line per skipped frame is what filled `main.log` with 20 550 frame lines for 30
   * hours of traffic — the log itself became part of the cost it was reporting on.
   */
  private noteSkippedFrame(now: number): void {
    this.skippedFrames += 1;
    if (now - this.skippedFramesAt < SKIPPED_FRAME_LOG_MS) return;
    this.skippedFramesAt = now;
    const count = this.skippedFrames;
    this.skippedFrames = 0;
    this.deps.log.info(`[timeline] skipped ${count} identical frame(s): renderer already holds them`);
  }

  /** View for an `init` message; conversation is sent by the caller from `focusedFrame()`. */
  viewForInit(frame: SessionFrame, conversation: ConversationState): SessionView {
    const view = viewFromFrame(frame, conversation);
    this.lastView = view;
    return view;
  }

  private scheduleCacheWrite(entry: SessionEntry): void {
    this.cacheWriter?.schedule(entry.workspaceRoot, entry.sessionRootRunId, entry.conversation, {
      fromCache: entry.fromCache,
    });
  }
}

/**
 * 一轮的内容摘要：行数 + 事件水位 + 状态 + 几个终态回执。
 *
 * 两处共用：帧级指纹（`frameStamp`）和「这一轮的行上次已经发过」的记账（`sentRunShapes`）。
 * 不变的前提是行只能经 reducer 追加/改写，而每次 apply 都会推进 `lastSeq`。
 */
function runShape(r: RunView): string {
  // 缓存帧（`paintFromCache`）里的轮可能是磁盘上读回来的半成品，数组字段可能缺 ——
  // 去重指纹在这里绝不能把一帧缓存首绘于死地。
  return `${r.runId}:${r.items?.length ?? 0}:${r.lastSeq}:${r.status}:${r.streamError == null ? "" : "err"}:${r.mirrorDesynced ? "desync" : ""}:${r.todos?.length ?? 0}:${r.restored == null ? "" : "restored"}:${r.lastCompaction == null ? "" : "compacted"}`;
}

/**
 * Content fingerprint of one frame, cheap enough to compute on every post.
 *
 * The invariant it rests on: conversation content only changes through a reducer action, and every
 * applied `run_events` row advances that run's `lastSeq` (or changes its row count / status). So
 * equal summaries mean equal frame content — and the frame can be dropped before the multi-MB
 * serialization instead of after it. View-level and aggregate run fields are in here too, so a
 * host-local action cannot slip past on a `lastSeq` that did not move.
 */
function frameStamp(
  frame: SessionFrame,
  crossJson: string,
  ctx: {
    budget: number;
    maxItems: number;
    lazyOff: boolean;
    resetSession: boolean;
    forceSessionReset: boolean;
  },
): string {
  const runs = frame.conversation.runs;
  let items = 0;
  const shape: string[] = [];
  for (const r of runs) {
    items += r.items.length;
    shape.push(runShape(r));
  }
  return [
    ctx.resetSession ? "reset" : "",
    ctx.forceSessionReset ? "force" : "",
    ctx.lazyOff ? "lazy-off" : "lazy-on",
    String(ctx.budget),
    String(ctx.maxItems),
    frame.phase,
    frame.sessionRootRunId ?? "-",
    frame.draftId ?? "-",
    frame.parentRunId ?? "-",
    frame.origin ?? "-",
    frame.title ?? "-",
    frame.phase === "error" ? String(frame.error ?? "-") : "",
    `${runs.length}/${items}`,
    shape.join(","),
    crossJson,
  ].join("|");
}

/** Wire view derived from a frame; `runIds` reflects the rows actually shipped. */
function viewFromFrame(frame: SessionFrame, shipped?: ConversationState): SessionView {
  const conversation = normalizeConversationState(shipped ?? frame.conversation);
  return {
    phase: frame.phase,
    sessionRootRunId: frame.sessionRootRunId,
    draftId: frame.phase === "draft" ? frame.draftId : null,
    title: frame.title,
    runIds: conversation.runs.map((r) => r.runId),
    error: frame.phase === "error" ? frame.error : null,
    origin: frame.origin,
  };
}

export function makeDraftId(): string {
  return `${SIDEBAR_DRAFT_RUN_ID_PREFIX}${Date.now()}`;
}
