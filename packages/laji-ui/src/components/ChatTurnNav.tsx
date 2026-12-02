// In-chat turn navigation (DeepSeek-style): dash rail hugging the chat edge + chevron popover list.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import { visibleRunsOf, visibleTimelineRuns } from "@laji/client-core/shared/reducer";

import { useI18n } from "../i18n";
import type { DeferredRunIds } from "../history-arrival";
import { useHistoryLanding } from "../hooks/useHistoryLanding";

export interface ChatTurnNavProps {
  conversation: ConversationState;
  /**
   * Visible turns scoped to the session on screen. Callers that know which session is selected pass
   * it so the rail lists exactly what the transcript shows; without it the rail falls back to every
   * visible turn in the conversation state, which during a switch still holds the session being
   * left.
   */
  runs?: readonly RunView[];
  scrollRef: RefObject<HTMLElement | null>;
  /** Session root placeholder when the first turn is not on the timeline yet. */
  sessionRootRunId?: string | null;
  sessionRootPrompt?: string | null;
  /**
   * Turns the host has not replayed yet (lazy history). They are not "still arriving", so they must
   * not keep the rail hidden — see `useHistoryLanding`.
   */
  deferredRunIds?: DeferredRunIds;
  /** Fired when the highlighted turn changes (scroll sync or click). */
  onActiveTurnChange?: (runId: string | null) => void;
  /**
   * The user jumped to a turn that still has no rows (lazy history). The host should replay exactly
   * that turn; the rail lists every turn of the session, so its chip exists either way.
   */
  onRequestRun?: (runId: string) => void;
  /**
   * Host-side landing for a rail click. It also disarms the transcript's bottom follow, so the turn
   * stays where the user put it; without it the rail only scrolls (see `scrollToRun` below).
   */
  onJumpToRun?: (runId: string) => boolean;
}

function turnLabel(prompt: string): string {
  const t = prompt.trim().replace(/\s+/g, " ");
  return t === "" ? "…" : t;
}

/** Natural dash pitch of `.chat-turn-nav-rail` (10px dash + 5px gap); mirrors styles.css. */
/**
 * Within this many pixels of the newest content the reader counts as being *on* the newest turn.
 * The rail's anchor line cannot express that on its own — see `syncActiveFromScroll`.
 */
const AT_BOTTOM_PX = 4;

const DASH_H = 10;
const DASH_GAP = 5;
/** Compression floors: below these a dash stops reading as a dash and stops being clickable. */
const DASH_MIN_H = 5;
const DASH_MIN_GAP = 2;

export function ChatTurnNav({
  conversation,
  runs: scopedRuns,
  scrollRef,
  sessionRootRunId,
  sessionRootPrompt,
  deferredRunIds,
  onActiveTurnChange,
  onRequestRun,
  onJumpToRun,
}: ChatTurnNavProps) {
  const { t } = useI18n();
  // One chip per row the transcript renders. A session-scoped list still carries the turns that
  // are folded into another row (continuations, plan children, delegated sub-agents, parallel
  // branches); listing those invents chips with no `[data-run-id]` to scroll to, which is what
  // miscounted the rail and left click/highlight landing on a neighbouring turn.
  const runs = useMemo(
    () => (scopedRuns ? visibleRunsOf([...scopedRuns]) : visibleTimelineRuns(conversation)),
    [scopedRuns, conversation],
  );
  const items = useMemo(() => {
    const out: { runId: string; label: string }[] = [];
    // Stands in for a session whose root turn is not on the timeline yet, and only while there is
    // nothing else to list — the same condition `Conversation` uses for its root banner. Adding it
    // beside another session's turns is what made the rail briefly show more chips than runs.
    if (sessionRootRunId && sessionRootPrompt?.trim() && runs.length === 0) {
      out.push({ runId: sessionRootRunId, label: turnLabel(sessionRootPrompt) });
    }
    for (const run of runs) {
      out.push({ runId: run.runId, label: turnLabel(run.prompt) });
    }
    return out;
  }, [runs, sessionRootRunId, sessionRootPrompt]);

  const runIds = useMemo(() => items.map((i) => i.runId), [items]);
  // Opening a session lands on its newest turn and then keeps absorbing stored rows. Until that is
  // done there is no steady "turn under the viewport" to describe, so the rail stays out of the way
  // and appears once the pane has settled on the last turn.
  const landing = useHistoryLanding(conversation, scrollRef, sessionRootRunId, deferredRunIds);
  // The pane opens pinned to the newest turn, so that is the chip to light before any scroll event
  // has been read — not the first one.
  const [activeRunId, setActiveRunId] = useState<string | null>(runIds[runIds.length - 1] ?? null);
  const navRef = useRef<HTMLElement>(null);
  /** Turn the user jumped to that is still waiting for its rows (see `jumpTo`). */
  const pendingJump = useRef<string | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const syncFrame = useRef(0);
  const railRef = useRef<HTMLDivElement>(null);
  const footRef = useRef<HTMLDivElement>(null);

  const syncActiveFromScroll = useCallback(() => {
    if (syncFrame.current !== 0) return;
    syncFrame.current = requestAnimationFrame(() => {
      syncFrame.current = 0;
      const root = scrollRef.current;
      if (!root || runIds.length === 0) return;
      // The rail follows the row under the anchor. While the pane is still being pinned to its
      // newest turn the row under the anchor is the newest one anyway, so there is nothing to skip
      // here any more — the earlier guard existed only while the transcript was held hidden.
      const anchor = root.getBoundingClientRect().top + 72;
      // Sitting at the bottom *is* being on the newest turn, and the anchor line cannot say so: it
      // sits near the top of the viewport, so a newest turn shorter than that falls entirely below
      // it and the rail lights the turn above — the second-to-last chip on opening a short session.
      if (root.scrollHeight - root.scrollTop - root.clientHeight <= AT_BOTTOM_PX) {
        const newest = runIds[runIds.length - 1]!;
        setActiveRunId((prev) => (prev === newest ? prev : newest));
        return;
      }
      let current = runIds[0]!;
      for (const id of runIds) {
        const el = root.querySelector(`[data-run-id="${CSS.escape(id)}"]`);
        if (!(el instanceof HTMLElement)) continue;
        if (el.getBoundingClientRect().top <= anchor) current = id;
      }
      setActiveRunId((prev) => (prev === current ? prev : current));
    });
  }, [scrollRef, runIds]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    syncActiveFromScroll();
    root.addEventListener("scroll", syncActiveFromScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", syncActiveFromScroll);
      if (syncFrame.current !== 0) {
        cancelAnimationFrame(syncFrame.current);
        syncFrame.current = 0;
      }
    };
  }, [scrollRef, syncActiveFromScroll, items.length, conversation]);

  useEffect(() => {
    // A session opens at its newest turn and the chip list is re-scoped on every switch, so the
    // highlight follows the newest chip — including when the previous highlight no longer names a
    // chip at all, which would otherwise leave the rail pointing at an unrelated turn until the
    // next scroll. Seeding the first chip made the rail read "first turn" for the whole time the
    // history was still landing, and then jump to the last.
    if (runIds.length === 0) {
      setActiveRunId((prev) => (prev === null ? prev : null));
      return;
    }
    setActiveRunId((prev) =>
      prev !== null && runIds.includes(prev) ? prev : runIds[runIds.length - 1]!,
    );
  }, [runIds]);

  useEffect(() => {
    onActiveTurnChange?.(activeRunId);
  }, [activeRunId, onActiveTurnChange]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      const nav = navRef.current;
      if (nav && ev.target instanceof Node && nav.contains(ev.target)) return;
      setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      setOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    const list = open ? popoverRef.current : null;
    if (!list || !activeRunId) return;
    const btn = list.querySelector(`[data-turn-id="${CSS.escape(activeRunId)}"]`);
    if (!(btn instanceof HTMLElement)) return;
    // Scroll only the popover list. scrollIntoView also walks ancestors and a
    // smooth animation latches the conversation scrollport while the user wheel.
    const top = btn.offsetTop;
    const bottom = top + btn.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [activeRunId, open]);

  const scrollToRun = useCallback(
    (runId: string): boolean => {
      const root = scrollRef.current;
      if (!root) return false;
      const el = root.querySelector(`[data-run-id="${CSS.escape(runId)}"]`);
      if (!(el instanceof HTMLElement)) return false;
      el.scrollIntoView({ block: "start", behavior: "auto" });
      return true;
    },
    [scrollRef],
  );

  const jumpTo = useCallback(
    (runId: string) => {
      const run = runs.find((r) => r.runId === runId);
      // A turn whose rows have not arrived lands on a seeded placeholder, and the jump gets pushed
      // away as soon as the content shows up. Ask the host for that one turn, then re-apply the jump
      // when it actually has rows.
      pendingJump.current = run && run.lastSeq === 0 && run.items.length === 0 ? runId : null;
      onRequestRun?.(runId);
      // The host knows how to hold the position; the local fallback only scrolls, for hosts that
      // pass no handler.
      const landed = onJumpToRun ? onJumpToRun(runId) : scrollToRun(runId);
      if (landed) {
        setActiveRunId(runId);
        setOpen(false);
      }
    },
    [onJumpToRun, onRequestRun, runs, scrollToRun],
  );

  useEffect(() => {
    const id = pendingJump.current;
    if (!id) return;
    const run = runs.find((r) => r.runId === id);
    if (run && run.lastSeq === 0 && run.items.length === 0) return;
    pendingJump.current = null;
    if (!onJumpToRun || !onJumpToRun(id)) scrollToRun(id);
  }, [conversation, onJumpToRun, runs, scrollToRun]);

  // The rail is one dash per turn at a fixed pitch, so a long session runs past the pane and its
  // dashes spill out of the window (the rail itself does not scroll). Compress the pitch until the
  // whole rail fits the height it actually has; the pane is the critical value, not a fixed count.
  useLayoutEffect(() => {
    const nav = navRef.current;
    const rail = railRef.current;
    if (!nav || !rail) return;
    const fit = () => {
      const foot = footRef.current;
      if (!foot) return;
      const cs = getComputedStyle(nav);
      const inner =
        nav.clientHeight -
        (Number.parseFloat(cs.paddingTop) || 0) -
        (Number.parseFloat(cs.paddingBottom) || 0);
      // The rail and the foot share the centered column, so the rail may only claim what is left.
      const available = inner - foot.offsetHeight;
      const count = items.length;
      const natural = count * DASH_H + Math.max(0, count - 1) * DASH_GAP;
      const scale = natural <= available ? 1 : available / natural;
      const h = Math.max(DASH_MIN_H, DASH_H * Math.min(1, Math.max(0, scale)));
      const gap = Math.max(DASH_MIN_GAP, DASH_GAP * Math.min(1, Math.max(0, scale)));
      rail.style.setProperty("--chat-turn-nav-dash-h", `${h.toFixed(2)}px`);
      rail.style.setProperty("--chat-turn-nav-dash-gap", `${gap.toFixed(2)}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    // Only the pane size drives the budget; writing the pitch back changes the rail, not the pane,
    // so this cannot feed itself.
    observer.observe(nav);
    return () => observer.disconnect();
  }, [items.length, landing]);

  // The rail is not rendered until the transcript has landed, so read the highlight off the
  // scrollport at that moment: a mount-time sync would have been taken while the pane was still
  // being filled and would light the wrong chip.
  useEffect(() => {
    if (!landing) syncActiveFromScroll();
  }, [landing, syncActiveFromScroll]);

  // A single turn has nothing to navigate. A session that is still landing is *not* this case: the
  // rail stays mounted below and only hides itself, because unmounting it resizes the transcript.
  if (items.length < 2) return null;

  return (
    <nav
      ref={navRef}
      // Mounted while landing, not `null`: the workspace layout keys off `:has(.chat-turn-nav)`, so
      // adding or removing this element resizes the transcript — a jump in the very offset the rail
      // is about to describe. It waits in place and is revealed once the pane has landed.
      className={`chat-turn-nav chat-turn-nav--dash${landing ? " chat-turn-nav--landing" : ""}`}
      aria-hidden={landing || undefined}
      aria-label={t("turnNav.aria")}
    >
      <div className="chat-turn-nav-rail" ref={railRef}>
        {items.map((item) => (
          <button
            key={item.runId}
            type="button"
            data-turn-id={item.runId}
            className={`chat-turn-nav-dash${item.runId === activeRunId ? " active" : ""}`}
            title={item.label}
            aria-label={item.label}
            aria-current={item.runId === activeRunId ? "true" : undefined}
            onClick={() => jumpTo(item.runId)}
          />
        ))}
      </div>
      <div className="chat-turn-nav-foot" ref={footRef}>
        <button
          ref={toggleRef}
          type="button"
          className="chat-turn-nav-toggle"
          aria-expanded={open}
          aria-controls="chat-turn-nav-popover"
          aria-label={t("turnNav.toggle")}
          title={t("turnNav.toggle")}
          onClick={() => setOpen((v) => !v)}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d={open ? "M4 10L8 6L12 10" : "M4 6L8 10L12 6"}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <div
          id="chat-turn-nav-popover"
          ref={popoverRef}
          className="chat-turn-nav-popover"
          hidden={!open}
        >
          <ul className="chat-turn-nav-popover-list" aria-label={t("turnNav.popover")}>
            {items.map((item) => (
              <li key={item.runId}>
                <button
                  type="button"
                  data-turn-id={item.runId}
                  className={`chat-turn-nav-popover-item${
                    item.runId === activeRunId ? " active" : ""
                  }`}
                  title={item.label}
                  onClick={() => jumpTo(item.runId)}
                >
                  <span className="chat-turn-nav-popover-label">{item.label}</span>
                  <span className="chat-turn-nav-popover-tick" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </nav>
  );
}
