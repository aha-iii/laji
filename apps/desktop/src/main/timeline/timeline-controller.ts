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
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConversationState, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState } from "@laji/client-core/shared/reducer";
import type { ConversationAction } from "@laji/client-core/shared/reducer";

import { SIDEBAR_DRAFT_RUN_ID_PREFIX, workspaceKey } from "../../shared/run-list";
import type { SessionView } from "../../shared/session-view";
import {
  buildSnapshotWithPages,
  IPC_SNAPSHOT_MAX_ITEMS_PER_RUN,
  IPC_SNAPSHOT_WARN_BYTES,
  snapshotPayloadBytes,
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
  historyLimit: () => number;
  cache?: TimelineCacheStore | null;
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
  /** Increments per activation so a slow load can tell it was superseded. */
  private activationSeq = 0;
  private inFlightActivation: Promise<void> | null = null;

  constructor(private readonly deps: TimelineControllerDeps) {
    // The getter is passed through, not read once: `historyLimit` is a user setting.
    this.loader = new SessionLoader(deps.log, deps.historyLimit);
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
    const startedAtMs = Date.now();
    const defaults = this.deps.defaults();
    const known = this.registry.get(this.registry.sessionRootForRun(anchorRunId) ?? anchorRunId);

    // A session we already hold in memory goes on screen in this same tick, before any daemon
    // call. The frame is legal — the entry is `ready` and not cache-painted — and the rebuild
    // below still runs, so what the user sees while the daemon answers is a projection that is
    // about to be confirmed, never a verdict of its own.
    //
    // A running turn's entry is current with `run_events` by construction (we hold its
    // `StreamRun`), so it is finished: that is the original fast path, unchanged. An idle entry
    // is only *probably* current — this daemon serves several clients, unlike Codex's
    // single-writer rollout file — so the reconcile decides. It repaints only when the daemon
    // disagrees (`sameTimelineShape`), which is what keeps the instant frame from flickering.
    const instant = known !== null && known.loadState === "ready" && !known.fromCache;
    if (instant) {
      this.registry.focus(known.sessionRootRunId);
      if (!opts.deferFrame) this.postEntry(known, "ready");
      if (activeRun(known.conversation) !== null) {
        this.logActivation(anchorRunId, startedAtMs, "live");
        return;
      }
    } else {
      this.registry.focus(anchorRunId);
      if (!opts.deferFrame) this.postFrame(loadingFrame(anchorRunId), {});
      void this.paintFromCache(seq, anchorRunId, workspaceRoot, defaults);
    }

    let client: DaemonClient;
    const clientFromMs = Date.now();
    try {
      client = await this.deps.ensureClient();
    } catch (e) {
      this.failActivation(seq, anchorRunId, describeError(e));
      throw e;
    }

    let loaded;
    const loadFromMs = Date.now();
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
    //
    // The one frame worth withholding is an instant frame the daemon has just confirmed row for
    // row: pushing the whole conversation over IPC again says nothing new and can cost the user
    // their scroll position. `deferFrame` callers need a frame and always get one.
    const confirmedInstant =
      instant &&
      entry.sessionRootRunId === known.sessionRootRunId &&
      sameTimelineShape(known.conversation, entry.conversation);
    if (opts.deferFrame || !confirmedInstant) {
      this.postEntry(entry, entry.loadState === "ready" ? "ready" : "loading");
    }
    this.logActivation(anchorRunId, startedAtMs, instant ? "reconciled" : "rebuild", {
      clientMs: clientFromMs - startedAtMs,
      loadMs: Date.now() - loadFromMs,
      repainted: !confirmedInstant,
    });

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
  ): Promise<void> {
    if (!this.cache) return;
    const record = await this.cache.read(workspaceKey(workspaceRoot), sessionRootRunId);
    if (!record || this.isSuperseded(seq)) return;
    if (this.registry.focused !== sessionRootRunId) return;
    const entry = this.registry.paintCache(
      sessionRootRunId,
      workspaceRoot,
      record.conversation,
      defaults,
    );
    if (!entry || !entry.fromCache) return;
    this.postEntry(entry, "loading");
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
    return { entry, focused: entry.sessionRootRunId === this.registry.focused };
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
   * then oversized runs are paged so a long session cannot blow the IPC message limit.
   */
  postFrame(
    frame: SessionFrame,
    opts: { resetSession?: boolean; forceSessionReset?: boolean },
  ): void {
    const { conversation, pages } = buildSnapshotWithPages(
      frame.conversation,
      IPC_SNAPSHOT_MAX_ITEMS_PER_RUN,
    );
    const bytes = snapshotPayloadBytes(conversation);
    if (bytes > IPC_SNAPSHOT_WARN_BYTES) {
      this.deps.log.warn(`[timeline] frame ${bytes} bytes exceeds warn threshold ${IPC_SNAPSHOT_WARN_BYTES}`);
    }
    const view = viewFromFrame(frame, conversation);
    this.lastView = view;
    // Time the hand-off itself: the payload is structured-cloned into the renderer, and that is the
    // part of a frame that scales with conversation size while blocking this process.
    const handOffFromMs = Date.now();
    this.deps.host.post({
      type: "snapshot",
      conversation,
      parentRunId: frame.parentRunId,
      resetSession: opts.resetSession ?? false,
      sessionView: view,
      ...(opts.forceSessionReset ? { forceSessionReset: true as const } : {}),
    });
    for (const page of pages) {
      this.deps.host.post({
        type: "timelineRunPage",
        runId: page.runId,
        pageIndex: page.pageIndex,
        totalPages: page.totalPages,
        items: page.items,
        omittedMiddle: page.omittedMiddle,
      });
    }
    const handOffMs = Date.now() - handOffFromMs;
    if (handOffMs >= SLOW_FRAME_POST_MS) {
      this.deps.log.warn(
        `[timeline] frame hand-off ${handOffMs}ms (${bytes} bytes, ${conversation.runs.length} runs, ${pages.length} pages, phase=${frame.phase})`,
      );
    }
  }

  /** View for an `init` message; conversation is sent by the caller from `focusedFrame()`. */
  viewForInit(frame: SessionFrame, conversation: ConversationState): SessionView {
    const view = viewFromFrame(frame, conversation);
    this.lastView = view;
    return view;
  }

  /** One line per activation: which route it took, and how the time before the frame was spent. */
  private logActivation(
    anchorRunId: string,
    startedAtMs: number,
    route: "live" | "reconciled" | "rebuild",
    timing: { clientMs?: number; loadMs?: number; repainted?: boolean } = {},
  ): void {
    const parts = [`route=${route}`];
    if (timing.clientMs !== undefined) parts.push(`client=${timing.clientMs}ms`);
    if (timing.loadMs !== undefined) parts.push(`load=${timing.loadMs}ms`);
    if (timing.repainted !== undefined) parts.push(`repaint=${timing.repainted ? "sent" : "skipped"}`);
    parts.push(`total=${Date.now() - startedAtMs}ms`);
    this.deps.log.info(`[timeline] activate ${anchorRunId} ${parts.join(" ")}`);
  }

  private scheduleCacheWrite(entry: SessionEntry): void {
    this.cacheWriter?.schedule(entry.workspaceRoot, entry.sessionRootRunId, entry.conversation, {
      fromCache: entry.fromCache,
    });
  }
}

/**
 * Whether a rebuilt conversation is row for row what the instant frame already showed. Deliberately
 * structural and conservative: a false negative only costs one frame, while a false positive would
 * leave the renderer holding rows the daemon has since corrected.
 */
function sameTimelineShape(a: ConversationState, b: ConversationState): boolean {
  if (a.runs.length !== b.runs.length) return false;
  for (let i = 0; i < a.runs.length; i += 1) {
    const x = a.runs[i]!;
    const y = b.runs[i]!;
    if (x.runId !== y.runId || x.status !== y.status || x.replay !== y.replay) return false;
    if (x.items.length !== y.items.length || x.lastSeq !== y.lastSeq) return false;
  }
  return true;
}

/** Frame hand-off slower than this is worth a line: it runs on the main process's own thread. */
const SLOW_FRAME_POST_MS = 30;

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
