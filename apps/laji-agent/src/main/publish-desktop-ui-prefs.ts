import { writeDesktopUiPrefs, type DesktopUiPrefs } from "@laji/client-core/shared/desktop-ui-prefs";

import { uiPrefsFromSettings, type DesktopSettings } from "../shared/settings";

/**
 * Publish the chat switches for laji-vscode to consume.
 *
 * Code's user data dir is not the Agent's, so the webview cannot read these from
 * VS Code configuration; it watches `{dataRoot}/desktop-ui-prefs.json` instead
 * (see `packages/laji-client-core/src/shared/desktop-ui-prefs.ts`).
 */
export function publishDesktopUiPrefs(settings: DesktopSettings): DesktopUiPrefs {
  return writeDesktopUiPrefs(uiPrefsFromSettings(settings));
}
