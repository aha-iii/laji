// Display name for a sidebar space. The built-in default space is localised
// ("默认工作区" / "Home"); folders keep their basename.

import type { I18n } from "./i18n";

export function spaceLabel(t: I18n["t"], ws: { name: string; kind?: string }): string {
  return ws.kind === "workbench" ? t("sidebar.spaces.workbench") : ws.name;
}
