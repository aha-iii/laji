import { useState } from "react";

import type { GenericEventItem } from "@laji/client-core/shared/model";
import { formatTime } from "../format";
import { useT } from "../i18n";
import { Icon } from "./Icon";

/**
 * Generic card for `RunEvent` payload members this build does not model
 * (newer daemon events). Shows the member name and its JSON, folded by default.
 */
export function EventCard({ item }: { item: GenericEventItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="tool tool-cat-event">
      <button className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <Icon name="event" size={13} className="tool-icon" />
        <span className="tool-name">{humanize(item.payloadName)}</span>
        <span className="tool-summary" title={item.payloadName}>
          {item.payloadName}
        </span>
        <span className="tool-state">
          <span className="muted">{formatTime(item.timestampMs)}</span>
        </span>
      </button>
      {open && (
        <div className="tool-body">
          <pre className="event-json">{item.detailJson === "" ? t("event.noFields") : item.detailJson}</pre>
        </div>
      )}
    </div>
  );
}

/** `files_changed` → `files changed`; `contextCompacted` → `context compacted`. */
function humanize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
}
