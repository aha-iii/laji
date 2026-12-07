// In-memory session state: one independent entry per session root, like Codex holding one
// `CodexConversation` per conversation id instead of swapping an "active key" inside a
// single shared timeline.
//
// Deliberately IO-free so it can be unit tested without a daemon: streams and RPCs stay in
// the controller, replay stays in `SessionLoader`. The only mutation allowed here is
// appending a reducer action to the session that owns the run.
//
// Invariants:
//   - a run event is applied to exactly one session, resolved via `runToSession`;
//   - conversations are never merged across sessions and never "best-of" picked;
//   - `focused` decides what is pushed to the renderer, never what is retained.

import type { ConversationState, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState, reduceConversation } from "@laji/client-core/shared/reducer";
import type { ConversationAction } from "@laji/client-core/shared/reducer";

import { conversationBelongsToSession, hasSessionRoot } from "./contract";
import { capConversationForCache } from "./timeline-cache";

/**
 * 展示用的附件路径（图片 / 拖入的文件）只能从缓存里带过来。
 *
 * daemon 的 `RunSummary` 没有这个字段（`runMetaFromSummary` 一律填 `[]`），能补回它的只有那一轮自己
 * 回放时的 `mediaAttached` 事件。而历史是分批懒回放的（开屏只订最新一轮，其余等滚动）：种子帧一落地
 * 就把缓存里已画好的附件抹掉，用户看到的就是「刚才还有图，一瞬就没了」；没被回放到的轮次则再也不出现。
 * 所以整份替换时把上一态已知的附件路径接过来，让回放只负责补新的、不负责恢复旧的。
 */
function carryDisplayMeta(
  prev: ConversationState,
  next: ConversationState,
  /** 只接这些轮次（默认全部）：已经读到行的轮次由自己那次回放负责，不去碰它的 meta。 */
  allow: (run: ConversationState["runs"][number]) => boolean = () => true,
): ConversationState {
  if (prev.runs.length === 0) return next;
  const byId = new Map(prev.runs.map((r) => [r.runId, r] as const));
  let carried = 0;
  const runs = next.runs.map((run) => {
    const old = byId.get(run.runId);
    if (!old || !allow(run)) return run;
    const paths =
      run.explicitPaths.length === 0 && old.explicitPaths.length > 0 ? old.explicitPaths : run.explicitPaths;
    const openFiles = run.openFilesCount > 0 ? run.openFilesCount : old.openFilesCount;
    const selection = run.selection ?? old.selection;
    if (paths === run.explicitPaths && openFiles === run.openFilesCount && selection === run.selection) {
      return run;
    }
    carried += 1;
    return { ...run, explicitPaths: paths, openFilesCount: openFiles, selection };
  });
  return carried === 0 ? next : normalizeConversationState({ ...next, runs });
}

/**
 * 把缓存里的行贴到刚从 daemon 拿到的种子状态上：轮次列表以 daemon 为准，只有**还没读到行的**轮次
 * 拿缓存里的行、seq 与 run 级状态（`restored` / `changes` / metrics / todos …）；已经读到行的轮次
 * 一个字也不动。run 级状态必须跟过来，原因见下面的注释：水位贴住了，回放就再也补不出它们。
 */
function mergeCachedRows(base: ConversationState, cached: ConversationState): ConversationState {
  const byId = new Map(cached.runs.map((r) => [r.runId, r] as const));
  let filled = 0;
  const runs = base.runs.map((run) => {
    if (run.items.length > 0 || run.lastSeq > 0) return run;
    const hit = byId.get(run.runId);
    if (!hit || hit.items.length === 0) return run;
    filled += 1;
    // 贴回的不只是行：水位一旦贴回，L0 回放里那些历史事件会被 `ev.seq <= lastSeq` 这道幂等闸门
    // 全部丢掉，而 `restored` / `changes` 只存在于事件里 —— 不一起贴回来就永久丢失，表现是「撤销
    // 后重进会话，卡片从已撤销跳回未撤销」。字段集与 `bootstrapFromUntrustedCache` 保持一致。
    return {
      ...run,
      status: hit.status,
      items: hit.items,
      metrics: hit.metrics,
      error: hit.error,
      lastSeq: hit.lastSeq,
      endedAtMs: hit.endedAtMs,
      streamError: hit.streamError,
      // `changes` 是终态之后才发的汇总：缓存可能还没拿到它就落了盘，别用它盖掉种子里的值。
      changes: hit.changes ?? run.changes,
      restored: hit.restored,
      todos: hit.todos,
      contextBreakdown: hit.contextBreakdown,
      queryRefined: hit.queryRefined,
      lastCompaction: hit.lastCompaction,
      // 行都贴回来了，附件路径自然一起：种子里的 `explicitPaths` 永远是空的。
      ...(hit.explicitPaths.length === 0 ? {} : { explicitPaths: hit.explicitPaths }),
    };
  });
  const merged = filled === 0 ? base : normalizeConversationState({ ...base, runs });
  return carryDisplayMeta(cached, merged, (run) => run.items.length === 0);
}

/** Retained sessions before the least recently touched inactive one is dropped. */
export const SESSION_REGISTRY_MAX = 32;

/** Load state of one session's timeline; `error` is only set for a failed L0 replay. */
export type SessionLoadState = "loading" | "ready" | "error";

export interface SessionEntry {
  readonly sessionRootRunId: string;
  readonly workspaceRoot: string;
  conversation: ConversationState;
  parentRunId: string | null;
  mode: UiMode;
  modelId: string | null;
  loadState: SessionLoadState;
  error: string | null;
  /** True while rows come from the disk cache and L0 replay has not landed yet. */
  fromCache: boolean;
  touchedAtMs: number;
}

export interface SessionRegistryOptions {
  max?: number;
  now?: () => number;
}

export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>();
  /** Every run id (including sub-agent children) → the session root that displays it. */
  private readonly runToSession = new Map<string, string>();
  private readonly max: number;
  private readonly now: () => number;
  private focusedRoot: string | null = null;

  constructor(opts: SessionRegistryOptions = {}) {
    this.max = opts.max ?? SESSION_REGISTRY_MAX;
    this.now = opts.now ?? (() => Date.now());
  }

  get focused(): string | null {
    return this.focusedRoot;
  }

  /** Session shown in the pane; `null` while the composer is on a blank draft. */
  focus(sessionRootRunId: string | null): void {
    this.focusedRoot = sessionRootRunId;
    if (sessionRootRunId !== null) this.touch(sessionRootRunId);
  }

  focusedEntry(): SessionEntry | null {
    return this.focusedRoot === null ? null : (this.entries.get(this.focusedRoot) ?? null);
  }

  get(sessionRootRunId: string): SessionEntry | null {
    return this.entries.get(sessionRootRunId) ?? null;
  }

  has(sessionRootRunId: string): boolean {
    return this.entries.has(sessionRootRunId);
  }

  all(): SessionEntry[] {
    return [...this.entries.values()];
  }

  /** Create (or return) the entry for a session root without touching its timeline. */
  ensure(
    sessionRootRunId: string,
    workspaceRoot: string,
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry {
    const existing = this.entries.get(sessionRootRunId);
    if (existing) {
      existing.touchedAtMs = this.now();
      return existing;
    }
    const entry: SessionEntry = {
      sessionRootRunId,
      workspaceRoot,
      conversation: EMPTY_CONVERSATION,
      parentRunId: null,
      mode: defaults.mode,
      modelId: defaults.modelId,
      loadState: "loading",
      error: null,
      fromCache: false,
      touchedAtMs: this.now(),
    };
    this.entries.set(sessionRootRunId, entry);
    this.runToSession.set(sessionRootRunId, sessionRootRunId);
    this.evict();
    return entry;
  }

  /**
   * Install the result of an L0 replay. The conversation is *replaced*, never merged: the
   * daemon event log is the authority, so anything the cache painted is discarded here.
   */
  commitDaemonLoad(
    sessionRootRunId: string,
    workspaceRoot: string,
    load: { conversation: ConversationState; parentRunId: string | null },
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry {
    const entry = this.ensure(sessionRootRunId, workspaceRoot, defaults);
    // 整份替换前先把附件路径接过来：种子帧不认识它们（见 carryDisplayMeta）。
    entry.conversation = carryDisplayMeta(
      normalizeConversationState(entry.conversation),
      normalizeConversationState(load.conversation),
    );
    entry.parentRunId = load.parentRunId;
    entry.loadState = hasSessionRoot(entry.conversation, sessionRootRunId) ? "ready" : "loading";
    entry.error = null;
    entry.fromCache = false;
    entry.touchedAtMs = this.now();
    this.mapRuns(entry);
    return entry;
  }

  /**
   * Paint disk-cache rows while L0 replay is in flight. Rejected unless the rows plausibly
   * belong to this session; a first paint is marked `fromCache` so no code path can mistake it for
   * truth or let it satisfy a `ready` frame, while a later fill only touches turns that still have
   * no rows. Returns `null` when nothing could be filled.
   */
  paintCache(
    sessionRootRunId: string,
    workspaceRoot: string,
    conversation: ConversationState,
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry | null {
    const normalized = normalizeConversationState(conversation);
    if (!conversationBelongsToSession(normalized, sessionRootRunId)) return null;
    const entry = this.ensure(sessionRootRunId, workspaceRoot, defaults);
    const current = normalizeConversationState(entry.conversation);
    // 贴进来的行同样受缓存预算约束：不约束的话，一个 96 MB 的会话会变成一帧 100 MB 的快照，序列化
    // 与解析要好几秒——用户看到的就是「历史没出来」。超出的轮次回到「没读」，交给 daemon 按需补。
    const budgeted = capConversationForCache(normalized);
    // 只补「还没读到行」的轮次：已有行的一律不动（真数据永远优先）。因此即便这一帧已经 ready、
    // 或已经补过几轮，也可以再补上剩下的——缓存读盘总会落在 daemon 种子帧之后（实测：种子帧
    // 与首次读只需 14 ms，读一份几十 MB 的 JSON 不可能赢），不给补就等于缓存永远上不了屏。
    const merged = current.runs.length > 0 ? mergeCachedRows(current, budgeted) : budgeted;
    if (merged === current) return null;
    const firstPaint = current.runs.length === 0;
    entry.conversation = merged;
    if (firstPaint) {
      entry.loadState = "loading";
      entry.fromCache = true;
    }
    entry.touchedAtMs = this.now();
    this.mapRuns(entry);
    return entry;
  }

  markError(sessionRootRunId: string, error: string): SessionEntry | null {
    const entry = this.entries.get(sessionRootRunId);
    if (!entry) return null;
    entry.loadState = "error";
    entry.error = error;
    entry.touchedAtMs = this.now();
    return entry;
  }

  /**
   * Append a reducer action to the session owning `runId`. Returns the mutated entry, or
   * null when the run maps to no known session — the caller must then buffer the event and
   * resolve ownership (`GetRun`) instead of guessing.
   */
  applyRunAction(runId: string, action: ConversationAction): SessionEntry | null {
    const root = this.sessionRootForRun(runId);
    if (root === null) return null;
    const entry = this.entries.get(root);
    if (!entry) return null;
    entry.conversation = reduceConversation(entry.conversation, action);
    entry.touchedAtMs = this.now();
    if (entry.loadState !== "error" && hasSessionRoot(entry.conversation, entry.sessionRootRunId)) {
      entry.loadState = "ready";
      // Rows now include daemon/live data for the root turn; the cache no longer governs.
      if (action.type !== "runCreated") entry.fromCache = false;
    }
    this.mapRuns(entry);
    return entry;
  }

  /** Register a run created in this process (or a sub-agent child) onto a session. */
  attachRun(runId: string, sessionRootRunId: string): void {
    this.runToSession.set(runId, sessionRootRunId);
  }

  /**
   * Which session owns `runId`. The map is only an index over the retained timelines, so a miss
   * falls back to scanning them — ownership is a fact about the rows, not separate state that can
   * drift. This is what keeps a cancel or stream error from being dropped after the index is lost.
   */
  sessionRootForRun(runId: string): string | null {
    const mapped = this.runToSession.get(runId);
    if (mapped !== undefined && this.entries.has(mapped)) return mapped;
    for (const entry of this.entries.values()) {
      if (!entry.conversation.runs.some((r) => r.runId === runId)) continue;
      this.runToSession.set(runId, entry.sessionRootRunId);
      return entry.sessionRootRunId;
    }
    return null;
  }

  /** True when any retained session still has a non-terminal run (background tasks included). */
  anyActiveRun(): boolean {
    for (const entry of this.entries.values()) {
      if (activeRun(entry.conversation) !== null) return true;
    }
    return false;
  }

  /** Session root of the newest session with a live run; used to reattach after reload. */
  liveSessionRoot(): string | null {
    let best: SessionEntry | null = null;
    for (const entry of this.entries.values()) {
      if (activeRun(entry.conversation) === null) continue;
      if (best === null || entry.touchedAtMs > best.touchedAtMs) best = entry;
    }
    return best?.sessionRootRunId ?? null;
  }

  delete(sessionRootRunId: string): void {
    this.entries.delete(sessionRootRunId);
    for (const [runId, root] of [...this.runToSession]) {
      if (root === sessionRootRunId) this.runToSession.delete(runId);
    }
    if (this.focusedRoot === sessionRootRunId) this.focusedRoot = null;
  }

  /** Forget a workspace's sessions (workspace removed); live runs elsewhere are unaffected. */
  deleteWorkspace(matches: (workspaceRoot: string) => boolean): void {
    for (const entry of [...this.entries.values()]) {
      if (matches(entry.workspaceRoot)) this.delete(entry.sessionRootRunId);
    }
  }

  private touch(sessionRootRunId: string): void {
    const entry = this.entries.get(sessionRootRunId);
    if (entry) entry.touchedAtMs = this.now();
  }

  private mapRuns(entry: SessionEntry): void {
    for (const run of normalizeConversationState(entry.conversation).runs) {
      this.runToSession.set(run.runId, entry.sessionRootRunId);
    }
  }

  /** Drop least recently touched sessions; focused and live ones are never evicted. */
  private evict(): void {
    if (this.entries.size <= this.max) return;
    const candidates = [...this.entries.values()]
      .filter((e) => e.sessionRootRunId !== this.focusedRoot && activeRun(e.conversation) === null)
      .sort((a, b) => a.touchedAtMs - b.touchedAtMs);
    let over = this.entries.size - this.max;
    for (const entry of candidates) {
      if (over <= 0) break;
      this.delete(entry.sessionRootRunId);
      over -= 1;
    }
  }
}
