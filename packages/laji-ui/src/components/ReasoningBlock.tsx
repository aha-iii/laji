import { useState } from "react";

import type { ReasoningItem } from "@laji/client-core/shared/model";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

/**
 * Folded "thinking" block for `AssistantDelta{kind: REASONING}`. Open while the
 * model is still streaming reasoning (so the user sees progress), collapsed
 * once answer text or a tool call follows. Rendered as plain preformatted text:
 * reasoning is not part of the answer and is never fed back to the model.
 */
export function ReasoningBlock({ item, live }: { item: ReasoningItem; live: boolean }) {
  const { t, tn } = useI18n();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  /** Reasoning models may stream thinking even in Ask; default visible until user collapses. */
  const open = userOpen ?? true;
  const words = item.text.split(/\s+/).filter(Boolean).length;
  return (
    <div className={`reasoning ${open ? "open" : ""}`}>
      <button className="tool-head" onClick={() => setUserOpen(!open)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <Icon name="event" size={13} className="tool-icon" />
        <span className="tool-name">{t(live ? "reasoning.live" : "reasoning.done")}</span>
        <span className="tool-summary">{tn("reasoning.words", words)}</span>
      </button>
      {open && (
        <div className="reasoning-body-scroll">
          <pre className="reasoning-body">{item.text}</pre>
        </div>
      )}
    </div>
  );
}
