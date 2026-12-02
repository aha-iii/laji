import type { ContextCompactedItem } from "@laji/client-core/shared/model";
import { formatTokens } from "../format";
import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Inline note: the daemon replaced early turns with a summary to stay within the context budget. */
export function ContextCompactedNote({
  item,
}: {
  item: ContextCompactedItem;
  onViewArchive?: (compactionId: string) => void;
}) {
  const t = useT();
  const method = t(item.summarizedByModel ? "compact.method.model" : "compact.method.truncate");
  const methodLabel = t(item.summarizedByModel ? "compact.byModel" : "compact.truncated");
  const grew = item.afterTokens >= item.beforeTokens;
  const key = grew ? "compact.summaryGrew" : "compact.summaryShrunk";
  const vars = {
    before: formatTokens(item.beforeTokens),
    after: formatTokens(item.afterTokens),
    mBefore: item.messagesBefore,
    mAfter: item.messagesAfter,
    method: methodLabel,
  };
  return (
    <div className="compact-note" role="note" title={`${item.messagesBefore} → ${item.messagesAfter}; ${method}`}>
      <Icon name="event" size={12} />
      <span>{t(key, vars)}</span>
    </div>
  );
}
