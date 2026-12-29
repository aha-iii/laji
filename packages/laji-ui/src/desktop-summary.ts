import type { WebviewI18n } from "./i18n";

/** Timeline only. Approval dialogs must retain the full planned arguments. */
export function desktopSummary(name: string, raw: string, t: WebviewI18n["t"]) {
  const tool = name.replaceAll("__", ":");
  if (tool !== "builtin:computer_use" && !tool.startsWith("mcp:pet-hands:")) return undefined;
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
  } catch { /* streaming arguments may still be incomplete */ }
  const app = typeof args.app === "string" ? args.app.slice(0, 48) : "";
  const goal = typeof args.goal === "string" ? args.goal.trim().slice(0, 60) : "";
  const op = args.op ?? (goal ? "run" : tool.split(":").pop());
  const action = op === "write" || op === "act" ? args.action : op;
  const label = t("desktop.title");
  let detail: string;
  switch (action) {
    case "run":
      detail = goal || label;
      break;
    case "open":
      detail = app ? `打开 ${app}` : label;
      break;
    case "sequence":
    case "run_steps":
      detail = Array.isArray(args.steps) ? t("desktop.steps", { n: args.steps.length }) : label;
      break;
    case "navigate":
    case "type_return": detail = t("desktop.navigate"); break;
    case "page_scan": detail = t("desktop.scan"); break;
    case "watch": detail = t("desktop.watch"); break;
    case "status": detail = t("desktop.status"); break;
    case "key": detail = t("desktop.key"); break;
    case "type":
    case "set_value": detail = t("desktop.type"); break;
    case "click":
    case "click_at":
    case "doubleclick":
    case "rightclick":
    case "hover": detail = t("desktop.click"); break;
    case "scroll": detail = t("desktop.scan"); break;
    case "read":
    case "look":
    case "screenshot":
    case "screen": detail = t("desktop.observe"); break;
    default: detail = label;
  }
  return { label: app || label, detail: !app && detail === label ? "" : detail };
}

// A completed run means the agent stopped working. A desktop goal may still
// need input. Only interpret the typed result of the latest relevant run.
export function desktopOutcomeLabel(
  items: readonly import("@laji/client-core/shared/model").RunItem[],
  t: WebviewI18n["t"],
): string | undefined {
  for (let i = items.length - 1; i >= 0; --i) {
    const item = items[i];
    if (item?.kind !== "tool") continue;
    if (item.toolName.replaceAll("__", ":") !== "builtin:computer_use") return undefined;
    try {
      const args = JSON.parse(item.argumentsJson);
      if ((args.op ?? (args.goal ? "run" : "")) !== "run") return undefined;
      const result = JSON.parse(item.output);
      switch (result.desktop_status) {
        case "needs_input": return t("desktop.needsInput");
        case "blocked": return t("desktop.blocked");
        case "budget_exhausted": return t("desktop.limit");
        case "paused": return t("desktop.paused");
        case "stopped": return t("desktop.stopped");
        case "failed": return t("desktop.failed");
        default: return undefined;
      }
    } catch {
      return item.state === "failed" ? t("desktop.failed") : undefined;
    }
  }
  return undefined;
}
