import { useEffect, useRef, useState, type RefObject } from "react";

import type { ConversationState } from "@laji/client-core/shared/model";

import { hasPendingHistory, type DeferredRunIds } from "../history-arrival";

/** Distance from the bottom (px) that still counts as "the pane is at the newest turn". */
const AT_BOTTOM_PX = 4;

/**
 * How long the transcript must stop changing before an opening session counts as landed.
 *
 * The pin writes the offset, then late layout arrives: inline images decode, code blocks mount,
 * media cards resolve. Watching the scrollport alone would call the session landed while its own
 * content is still resizing underneath it.
 */
const SETTLE_QUIET_MS = 250;

/**
 * Ceiling on waiting for a quiet moment. A turn whose stored rows never arrive (a terminal run can
 * carry none at all) must not keep the pane's own chrome off for good.
 */
const LANDING_MAX_MS = 3000;

/**
 * True while an opening session is still settling onto its newest turn.
 *
 * Opening a session pins the viewport to its newest turn and then keeps absorbing stored rows: rows
 * below the viewport through the follow path, rows above it through the scroll anchor, plus late
 * layout from images and code blocks. Until that is over there is no "turn under the viewport" to
 * describe, so anything that reports the transcript's *position* has to wait — otherwise it appears
 * while the pane is still on its way down, and the reader watches the rail show up first and the
 * transcript jump to the bottom afterwards.
 *
 * Landing means all three: no stored history outstanding, the scrollport actually at the bottom, and
 * nothing changing for `SETTLE_QUIET_MS`. The ceiling is what keeps an unanswerable case bounded.
 */
export function useHistoryLanding(
  conversation: ConversationState,
  scrollRef: RefObject<HTMLElement | null>,
  sessionKey: string | null | undefined,
  deferredRunIds?: DeferredRunIds,
): boolean {
  const [landed, setLanded] = useState(false);
  /** Read off the scrollport, not off the conversation: only the DOM knows where the pane is. */
  const atBottom = useRef(false);

  // A new session starts the wait over.
  useEffect(() => {
    setLanded(false);
    atBottom.current = false;
  }, [sessionKey]);

  useEffect(() => {
    if (landed) return;
    const root = scrollRef.current;
    if (!root) return;
    const read = () => {
      atBottom.current = root.scrollHeight - root.scrollTop - root.clientHeight <= AT_BOTTOM_PX;
    };
    read();
    root.addEventListener("scroll", read, { passive: true });
    const observer = new ResizeObserver(read);
    observer.observe(root);
    const content = root.firstElementChild;
    if (content) observer.observe(content);
    return () => {
      root.removeEventListener("scroll", read);
      observer.disconnect();
    };
  }, [landed, scrollRef, conversation]);

  useEffect(() => {
    if (landed) return;
    const timer = setTimeout(() => {
      if (atBottom.current && !hasPendingHistory(conversation, deferredRunIds)) setLanded(true);
    }, SETTLE_QUIET_MS);
    return () => clearTimeout(timer);
  }, [landed, conversation, deferredRunIds]);

  useEffect(() => {
    if (landed) return;
    const timer = setTimeout(() => setLanded(true), LANDING_MAX_MS);
    return () => clearTimeout(timer);
  }, [landed, sessionKey]);

  return !landed;
}
