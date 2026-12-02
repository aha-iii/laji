// Sidebar profile row: OS username → display name / initials; model settings → plan subtitle.

import type { DesktopSettings } from "./settings";

/** Lowercase words from OS username (`lu_congming` → `lu congming`). */
export function formatProfileDisplayName(osUser: string): string {
  const raw = osUser.trim();
  if (!raw) return "User";
  return raw
    .replace(/[._-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
    .join(" ");
}

/** Two-letter avatar initials (Cursor-style). */
export function profileInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  const one = parts[0] ?? displayName;
  return one.slice(0, 2).toUpperCase();
}

/** Subtitle under the display name (model / backend). */
export function profilePlanLabel(settings: Pick<DesktopSettings, "provider" | "baseUrl" | "modelId">): string {
  const id = settings.modelId.trim();
  // 2.0.2 起不再预置本地模型：空 modelId 就是 auto 路由（内置 OpenCode profile）。
  if (!id) return "Auto";
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}
