import { useCallback, useEffect, useState, type RefObject } from "react";

import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Match `useConversationScroll` stick-to-bottom threshold. */
const STICK_TO_BOTTOM_PX = 48;
const TOP_THRESHOLD_PX = 80;

export function ChatConversationScrollFab({
  scrollRef,
  onJumpBottom,
  onJumpTop,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Re-enable streaming auto-follow before scrolling to the bottom. */
  onJumpBottom: () => void;
  /**
   * The host owns the top of the transcript. With lazy history the first turn is often still
   * waiting for its rows, so `scrollTop = 0` lands on a placeholder — and because that write carries
   * no gesture, the sticky follow is still armed and the next commit drags the pane back down. Given
   * this callback the host resolves the first turn and disarms the follow; without it the pane still
   * scrolls itself, for hosts that have no deferred history to resolve.
   */
  onJumpTop?: () => void;
}) {
  const t = useT();
  const [showUp, setShowUp] = useState(false);
  const [showDown, setShowDown] = useState(false);

  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setShowUp(false);
      setShowDown(false);
      return;
    }
    const canScroll = el.scrollHeight > el.clientHeight + 2;
    if (!canScroll) {
      setShowUp(false);
      setShowDown(false);
      return;
    }
    setShowUp(el.scrollTop > TOP_THRESHOLD_PX);
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowDown(distance > STICK_TO_BOTTOM_PX);
  }, [scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // The transcript can grow without a scroll event and without the scrollport's own box changing
    // (images decoding, code blocks mounting). Without this the "jump to bottom" button never
    // reappears for a finished session that drifted off the bottom.
    const content = el.firstElementChild;
    if (content) ro.observe(content);
    return () => {
      el.removeEventListener("scroll", measure);
      ro.disconnect();
    };
  }, [scrollRef, measure]);

  const jumpTop = useCallback(() => {
    if (onJumpTop) {
      onJumpTop();
      measure();
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    measure();
  }, [scrollRef, onJumpTop, measure]);

  const jumpBottom = useCallback(() => {
    onJumpBottom();
    requestAnimationFrame(() => {
      const node = scrollRef.current;
      if (!node) return;
      const max = node.scrollHeight - node.clientHeight;
      if (max - node.scrollTop > 1) node.scrollTop = max;
      measure();
    });
  }, [scrollRef, onJumpBottom, measure]);

  if (!showUp && !showDown) return null;

  return (
    <div className="chat-conversation-scroll-fab" role="group" aria-label={t("scrollFab.aria")}>
      {showUp ? (
        <button
          type="button"
          className="chat-conversation-scroll-fab-btn"
          title={t("scrollFab.toTop")}
          aria-label={t("scrollFab.toTop")}
          onClick={jumpTop}
        >
          <Icon name="chevron" size={12} className="chat-conversation-scroll-fab-icon chat-conversation-scroll-fab-icon-up" />
        </button>
      ) : null}
      {showDown ? (
        <button
          type="button"
          className="chat-conversation-scroll-fab-btn"
          title={t("scrollFab.toBottom")}
          aria-label={t("scrollFab.toBottom")}
          onClick={jumpBottom}
        >
          <Icon
            name="chevron"
            size={12}
            className="chat-conversation-scroll-fab-icon chat-conversation-scroll-fab-icon-down"
          />
        </button>
      ) : null}
    </div>
  );
}
