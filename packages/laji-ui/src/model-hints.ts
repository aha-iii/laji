/** Model / routing hints for activity stream banners. */

/** Cloud Agents API (`provider = "cursor"`) — local tools never run. */
export function modelBlocksLocalTools(modelId: string | null): boolean {
  if (!modelId) return false;
  const id = modelId.toLowerCase();
  return id.startsWith("cursor/") || id.includes("provider=cursor");
}

/** Composer via local proxy or AUTO routing (default desktop). */
export function isLikelyComposerRouted(modelId: string | null): boolean {
  if (!modelId || modelId === "auto") return true;
  const id = modelId.toLowerCase();
  return id.includes("composer") || id.includes("8787");
}
