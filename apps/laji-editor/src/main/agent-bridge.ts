import { shell } from "electron";

import { buildAgentFocusUrl, buildAgentOpenUrl } from "@laji/bridge-client/agent";

export async function openWorkspaceInAgent(workspace: string): Promise<void> {
  await shell.openExternal(buildAgentOpenUrl(workspace));
}

export async function focusAgent(workspace: string): Promise<void> {
  await shell.openExternal(buildAgentFocusUrl(workspace));
}
