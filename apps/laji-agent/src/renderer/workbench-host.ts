// Bridge Agent desktop IPC + i18n into @laji/workbench WorkbenchHost (Editor + Panel terminal).

import type { WorkbenchHost } from "@laji/workbench/host";

import { invoke, onDesktopEvent } from "./bridge";
import type { I18n } from "./i18n";

export function createAgentWorkbenchHost(i18n: I18n): WorkbenchHost {
  return {
    invoke: (method, params) => invoke(method as never, params as never) as Promise<unknown>,
    onDesktopEvent: (handler) =>
      onDesktopEvent((ev) => {
        if (ev.type === "terminal:data" || ev.type === "terminal:exit") handler(ev);
      }),
    t: (key, params) => i18n.t(key as never, params),
  };
}
