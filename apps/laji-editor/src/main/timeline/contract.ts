// Session timeline contract for the desktop main process.
//
// Truth model (mirrors OpenAI Codex `codex-rs` rollout discipline):
//
//   L0  daemon `run_events` (SQLite, PRIMARY KEY (run_id, event_seq)) — append-only,
//       the ONLY authority. `StreamRun(run_id, after_event_seq = 0)` replays it in full,
//       including for terminal runs (see proto/laji/agent/v1/event.proto).
//   L1  SessionLoader — the only code allowed to build a `ConversationState` for a
//       session, always by replaying L0 from seq 0.
//   L2  SessionRegistry / SessionInstance — in-memory per-session state; run events are
//       only ever appended, never merged across sessions or "best-of" picked.
//   L3  TimelineCache (disk) — optimistic first paint only. It may fill a `loading`
//       frame so a reopened session is not blank, and it is replaced wholesale once L0
//       replay lands. It must never suppress a StreamRun and never merge into L0 data.
//
// The bug class this contract exists to prevent: a cached projection was merged into the
// conversation before `ensureStreamsForConversation` ran, which made runs look already
// materialized (`run.items.length > 0`), so StreamRun was skipped and the stale cache
// became what the user saw. Any load path that can skip L0 replay is a regression.

import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

/**
 * Session pane lifecycle. Kept to exactly these four so the renderer needs no new
 * branches: `draft` → home composer, `loading` / `ready` → chat, `error` → retry card.
 */
export type SessionPhase = "draft" | "loading" | "ready" | "error";

/** Where the timeline rows in a frame came from; diagnostics + cache discipline. */
export type TimelineOrigin =
  /** Replayed from daemon `run_events`; the only origin allowed on a `ready` frame. */
  | "daemon"
  /** Disk cache optimistic paint; must be superseded by a `daemon` frame. */
  | "cache"
  /** Built in this process from a run the user just created (`CreateRun` → `runCreated`). */
  | "live";

interface FrameBase {
  /**
   * Session identity. Every frame and every run event carries it, so a late frame from
   * an abandoned load is dropped by identity comparison rather than by guessing with a
   * monotonic epoch counter.
   */
  readonly sessionRootRunId: string | null;
  readonly conversation: ConversationState;
  readonly origin: TimelineOrigin;
  /** Anchor for the next `CreateRun`; null when the session has no finished turn yet. */
  readonly parentRunId: string | null;
}

/** Blank composer: no session selected, timeline provably empty. */
export interface SessionDraftFrame extends FrameBase {
  readonly phase: "draft";
  readonly sessionRootRunId: null;
  /** Renderer-only sidebar row id (`sidebar-draft:*`). */
  readonly draftId: string;
  readonly title: null;
  readonly error: null;
}

/** A session is selected and L0 replay is in flight. Rows may be cache or live. */
export interface SessionLoadingFrame extends FrameBase {
  readonly phase: "loading";
  readonly sessionRootRunId: string;
  readonly draftId: null;
  readonly title: string | null;
  readonly error: null;
}

/** L0 replay finished and the session root turn is present. */
export interface SessionReadyFrame extends FrameBase {
  readonly phase: "ready";
  readonly sessionRootRunId: string;
  readonly draftId: null;
  readonly title: string | null;
  readonly error: null;
  readonly origin: "daemon" | "live";
}

export interface SessionErrorFrame extends FrameBase {
  readonly phase: "error";
  readonly draftId: null;
  readonly title: string | null;
  readonly error: string;
}

/**
 * The single shape describing "what the session pane shows". Conversation and phase are
 * one value, so `ready` + empty timeline (which rendered the Home screen under a session
 * title) cannot be represented, let alone sent.
 */
export type SessionFrame =
  | SessionDraftFrame
  | SessionLoadingFrame
  | SessionReadyFrame
  | SessionErrorFrame;

/** Run ids belonging to a session: the root turn plus anything parented into it. */
export function timelineRunsForSession(
  conversation: ConversationState,
  sessionRootRunId: string,
): RunView[] {
  return normalizeConversationState(conversation).runs.filter(
    (r) => r.runId === sessionRootRunId || r.parentRunId !== null,
  );
}

/** True when `conversation` carries the session root turn itself. */
export function hasSessionRoot(
  conversation: ConversationState,
  sessionRootRunId: string,
): boolean {
  return normalizeConversationState(conversation).runs.some((r) => r.runId === sessionRootRunId);
}

/**
 * True when every row could plausibly belong to this session: the root turn, or a
 * follow-up / branch parented somewhere. Used to reject a cache file that was written
 * for a different session before it is painted.
 */
export function conversationBelongsToSession(
  conversation: ConversationState,
  sessionRootRunId: string,
): boolean {
  const runs = normalizeConversationState(conversation).runs;
  if (runs.length === 0) return false;
  if (runs.some((r) => r.runId === sessionRootRunId)) return true;
  return runs.some((r) => r.parentRunId === sessionRootRunId);
}

function titleFor(conversation: ConversationState, sessionRootRunId: string): string | null {
  const runs = normalizeConversationState(conversation).runs;
  const root = runs.find((r) => r.runId === sessionRootRunId);
  return root?.prompt ?? runs[0]?.prompt ?? null;
}

export function draftFrame(draftId: string): SessionDraftFrame {
  return {
    phase: "draft",
    sessionRootRunId: null,
    conversation: EMPTY_CONVERSATION,
    origin: "live",
    parentRunId: null,
    draftId,
    title: null,
    error: null,
  };
}

export function loadingFrame(
  sessionRootRunId: string,
  opts: {
    conversation?: ConversationState;
    origin?: TimelineOrigin;
    parentRunId?: string | null;
    title?: string | null;
  } = {},
): SessionLoadingFrame {
  const conversation = normalizeConversationState(opts.conversation ?? EMPTY_CONVERSATION);
  return {
    phase: "loading",
    sessionRootRunId,
    conversation,
    origin: opts.origin ?? "daemon",
    parentRunId: opts.parentRunId ?? null,
    draftId: null,
    title: opts.title ?? titleFor(conversation, sessionRootRunId),
    error: null,
  };
}

/**
 * Only constructor for a `ready` frame. When the invariant does not hold — the root turn
 * is missing, or the rows came from disk cache rather than daemon replay — this returns a
 * `loading` frame instead, so an illegal frame is impossible by construction rather than
 * by every caller remembering to check.
 */
export function readyFrame(
  sessionRootRunId: string,
  conversation: ConversationState,
  opts: { origin: "daemon" | "live"; parentRunId: string | null },
): SessionReadyFrame | SessionLoadingFrame {
  const normalized = normalizeConversationState(conversation);
  if (!hasSessionRoot(normalized, sessionRootRunId)) {
    return loadingFrame(sessionRootRunId, {
      conversation: normalized,
      origin: opts.origin,
      parentRunId: opts.parentRunId,
    });
  }
  return {
    phase: "ready",
    sessionRootRunId,
    conversation: normalized,
    origin: opts.origin,
    parentRunId: opts.parentRunId,
    draftId: null,
    title: titleFor(normalized, sessionRootRunId),
    error: null,
  };
}

export function errorFrame(
  sessionRootRunId: string | null,
  error: string,
  opts: { conversation?: ConversationState; parentRunId?: string | null } = {},
): SessionErrorFrame {
  const conversation = normalizeConversationState(opts.conversation ?? EMPTY_CONVERSATION);
  return {
    phase: "error",
    sessionRootRunId,
    conversation,
    origin: "daemon",
    parentRunId: opts.parentRunId ?? null,
    draftId: null,
    title: sessionRootRunId ? titleFor(conversation, sessionRootRunId) : null,
    error,
  };
}

/** Renderer sidebar highlight: draft row id while drafting, else the session root. */
export function frameSidebarId(frame: SessionFrame): string | null {
  return frame.phase === "draft" ? frame.draftId : frame.sessionRootRunId;
}

/** True when the frame should render the chat pane rather than the home composer. */
export function frameShowsChat(frame: SessionFrame): boolean {
  return frame.phase === "loading" || frame.phase === "ready";
}
