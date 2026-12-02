// Bottom-right persistent error stack (IDEA's notification balloons): one card
// per unread failure, newest at the bottom, each dismissible and expandable.
// Sits above the task capsule and never takes layout space; the expanded task
// panel (z 110) may cover it when both are open.
//
// Like IDEA's default `Balloon` popup type, a balloon withdraws on its own after
// a few seconds. Withdrawing is *not* reading: the notice stays unread in the
// notification centre (the activity bar badge keeps counting it) and the footer
// link over there is only a shortcut. Hovering holds the balloon open, and it
// gets a fresh timeout once the pointer leaves.
//
// Dismissing a balloon is a *read* mark, not a delete: the notice stays in the
// notification centre's history (see notify.ts).
//
// The stack is keyboard reachable; the cards are buttons' siblings rather than
// nested buttons so a click on the body marks read without swallowing the ✕.

import { useEffect, useState } from "react";

import { useT } from "../i18n";
import { dismissNotification, useNotifications, type NotifItem } from "../notify";

/** IDEA's default balloon timeout is a few seconds; long enough to read a title. */
const BALLOON_MS = 8000;
/** Coarse tick — a balloon may overshoot its deadline by up to this much. */
const TICK_MS = 250;

function Card({
  item,
  onHold,
  onRelease,
}: {
  item: NotifItem;
  onHold: () => void;
  onRelease: () => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="nd-notif" role="alert" onMouseEnter={onHold} onMouseLeave={onRelease}>
      <span className="nd-notif-icon" aria-hidden>
        !
      </span>
      <div className="nd-notif-body">
        <div className="nd-notif-title">
          {item.title}
          {item.count > 1 ? <span className="nd-notif-count">{item.count}</span> : null}
        </div>
        {item.detail !== undefined ? (
          <>
            <div className={`nd-notif-detail${expanded ? " is-open" : ""}`}>{item.detail}</div>
            <button
              type="button"
              className="nd-notif-chev"
              title={expanded ? t("notif.collapse") : t("notif.expand")}
              aria-label={expanded ? t("notif.collapse") : t("notif.expand")}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "▴" : "▾"}
            </button>
          </>
        ) : null}
        {item.action !== undefined ? (
          <button
            type="button"
            className="nd-notif-action"
            onClick={() => {
              dismissNotification(item.id);
              item.action?.run();
            }}
          >
            {item.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        className="nd-notif-x"
        title={t("notif.dismiss")}
        aria-label={t("notif.dismiss")}
        onClick={() => dismissNotification(item.id)}
      >
        ✕
      </button>
    </div>
  );
}

export function NotificationStack() {
  const t = useT();
  const all = useNotifications();
  // Balloons are for failures the user has not acknowledged yet; info/success and
  // anything already read live only in the notification centre.
  const unreadErrors = all.filter((n) => n.level === "error" && !n.read);
  const [now, setNow] = useState(() => Date.now());
  const [held, setHeld] = useState<Record<number, number>>({});
  const [hovered, setHovered] = useState<number | null>(null);

  useEffect(() => {
    if (unreadErrors.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [unreadErrors.length]);

  const items = unreadErrors.filter(
    (n) => n.id === hovered || now < (held[n.id] ?? n.at + BALLOON_MS),
  );
  if (items.length === 0) return null;
  return (
    <div className="nd-notifs">
      {items.map((item) => (
        <Card
          key={item.id}
          item={item}
          onHold={() => setHovered(item.id)}
          onRelease={() => {
            setHovered((cur) => (cur === item.id ? null : cur));
            // A balloon that was being read gets its full timeout again, so it does
            // not vanish the instant the pointer leaves it.
            setHeld((prev) => ({ ...prev, [item.id]: Date.now() + BALLOON_MS }));
          }}
        />
      ))}
    </div>
  );
}
