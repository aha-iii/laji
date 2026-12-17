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
