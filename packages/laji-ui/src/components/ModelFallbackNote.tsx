import type { ModelFallbackItem } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Inline note for `ModelFallback`: the gateway moved the rest of this run to another model profile. */
export function ModelFallbackNote({ item }: { item: ModelFallbackItem }) {
  const t = useT();
  const from = item.fromModel || item.fromProfile || "?";
  const to = item.toModel || item.toProfile || "?";
  return (
    <div className="compact-note fallback-note" role="note" title={item.reason === "" ? undefined : t("fallback.reason", { reason: item.reason })}>
      <Icon name="refresh" size={12} />
      <span>
        {t("fallback.title")}: {t("fallback.summary", { from, to })}
        {item.reason !== "" && <span className="muted"> · {item.reason}</span>}
      </span>
    </div>
  );
}
