// Session pane state as seen by the renderer.
//
// This is the wire type from the main process (`DesktopSessionView` in the shared message
// protocol) plus the small predicates the renderer renders from. It is deliberately not a
// second model: the main process ships it inside every init/snapshot together with the
// `conversation` it describes, and the renderer never derives or repairs it.

import type { DesktopSessionView } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

export type SessionViewPhase = DesktopSessionView["phase"];
export type SessionView = DesktopSessionView;

export const EMPTY_SESSION_VIEW: SessionView = {
  phase: "draft",
  sessionRootRunId: null,
  draftId: null,
  title: null,
  runIds: [],
  error: null,
  origin: "live",
};

/** Sidebar highlight: the draft row while drafting, otherwise the bound session root. */
export function sidebarActiveId(view: SessionView): string | null {
  if (view.phase === "draft" && view.draftId) return view.draftId;
  return view.sessionRootRunId;
}

export function isSessionDraft(view: SessionView): boolean {
  return view.phase === "draft";
}

/** Chat pane (timeline + composer) rather than the home composer. */
export function sessionViewShowsChat(view: SessionView): boolean {
  return view.phase === "ready" || view.phase === "loading";
}

export type SessionPane = "loading" | "error" | "chat" | "home";

/**
 * Which pane the main area renders, decided from the frame and the rows that came with it and
 * from nothing else. Earlier this was a set of booleans in `App.tsx` that also consulted the
 * sidebar's remembered session; a draft frame while a session was remembered then read as "the
 * host disagrees with us" and pinned the window on the spinner, which no later frame could clear.
 *
 * `hasRows` is what makes a `loading` frame useful rather than a spinner: the disk-cache first
 * paint and the daemon turn skeleton both arrive as `loading` with rows already attached, and
 * those are worth showing while the event replay fills them in.
 */
export function sessionPane(view: { phase: SessionViewPhase }, hasRows: boolean): SessionPane {
  switch (view.phase) {
    case "error":
      return "error";
    case "loading":
      return hasRows ? "chat" : "loading";
    case "ready":
      // `ready` implies its root turn is on the timeline, so `hasRows` is a formality here.
      return hasRows ? "chat" : "loading";
    case "draft":
      return "home";
  }
}

/**
 * Pairing check between a frame and the conversation it arrived with.
 *
 * The main process makes this impossible to violate (`readyFrame()` downgrades to `loading`
 * when the root turn is absent). The renderer still asserts it so a protocol regression shows
 * up as a logged warning instead of silently rendering the home screen under a session title.
 */
export function sessionViewMatchesConversation(
  view: SessionView,
  conversation: ConversationState,
): boolean {
  const runIds = new Set(normalizeConversationState(conversation).runs.map((r) => r.runId));
  switch (view.phase) {
    case "draft":
      return runIds.size === 0;
    case "ready":
      return view.sessionRootRunId !== null && runIds.has(view.sessionRootRunId);
    case "loading":
    case "error":
      return true;
  }
}
