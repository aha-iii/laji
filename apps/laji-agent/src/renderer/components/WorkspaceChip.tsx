// IDEA-style project widget for the top bar: a colour badge with the workspace
// initials + the workspace name, mirroring the branch chip next to it.
// Display-only for now (tooltip carries the full path); a workspace switcher
// menu can hook into `onClick` later.

import { Icon } from "@nerve-ext/webview/components/Icon";

/** "recloud-platform" → "RP"; segments split on -/_/. and camelCase, max 2 letters. */
export function workspaceInitials(name: string): string {
  const parts = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[-_.\s]+/)
    .filter(Boolean);
  const letters = parts.slice(0, 2).map((p) => p.charAt(0).toUpperCase());
  return letters.join("") || name.slice(0, 2).toUpperCase();
}

export function WorkspaceChip({ path }: { path: string }) {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
  return (
    <button type="button" className="nd-ws-chip" title={path}>
      <span className="nd-ws-badge">{workspaceInitials(name)}</span>
      <span className="nd-ws-name">{name}</span>
      <Icon name="chevron" size={11} className="nd-ws-caret" />
    </button>
  );
}
