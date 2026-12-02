import type { McpConnectorExcludedItem } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Inline note when a single tool was excluded for this run due to invalid schema. */
export function McpConnectorExcludedNote({ item }: { item: McpConnectorExcludedItem }) {
  const t = useT();
  const label = item.toolName || "?";
  return (
    <div
      className="compact-note mcp-excluded-note"
      role="note"
      title={item.reason === "" ? undefined : item.reason}
    >
      <Icon name="warning" size={12} />
      <span>
        {t("mcpExcluded.title", { tool: label })}
        {item.server !== "" && (
          <span className="muted"> · {t("mcpExcluded.server", { server: item.server })}</span>
        )}
        {item.reason !== "" && <span className="muted"> · {item.reason}</span>}
      </span>
    </div>
  );
}
