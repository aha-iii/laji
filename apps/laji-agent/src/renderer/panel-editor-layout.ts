import type { OpenDoc, PanelTab } from "./state/desktop";

/** Default right panel width whenever the side panel is open (any tab).
 *  1:1 with the left work area (sidebar + chat) — the panel takes half the window. */
export const PANEL_OPEN_WIDTH_RATIO = 0.5;
export const PANEL_OPEN_WIDTH_MAX_PX = 960;
export const PANEL_OPEN_WIDTH_MIN_PX = 400;

/** Chat column floor while dragging the panel divider wider. IDE-like: the panel may
 *  take almost the whole window; 200px keeps a narrow but usable conversation strip. */
export const PANEL_CHAT_MIN_WIDTH_PX = 200;

/** @deprecated use PANEL_OPEN_* — kept for tests */
export const PANEL_EDITOR_WIDTH_RATIO = PANEL_OPEN_WIDTH_RATIO;
export const PANEL_EDITOR_WIDTH_MAX_PX = PANEL_OPEN_WIDTH_MAX_PX;
export const PANEL_EDITOR_WIDTH_MIN_PX = PANEL_OPEN_WIDTH_MIN_PX;

/** True when the active tab shows an editor-style document that should widen the panel. */
export function panelShowsEditorDoc(doc: OpenDoc | null, tab: PanelTab): boolean {
  if (!doc) return false;
  if (tab === "files" && (doc.kind === "file" || doc.kind === "plan")) return true;
  if (tab === "changes" && (doc.kind === "diff" || doc.kind === "runReview")) return true;
  return false;
}

export function defaultOpenPanelWidthPx(viewportWidth: number): number {
  const target = Math.round(viewportWidth * PANEL_OPEN_WIDTH_RATIO);
  return Math.max(PANEL_OPEN_WIDTH_MIN_PX, Math.min(PANEL_OPEN_WIDTH_MAX_PX, target));
}

export function defaultEditorPanelWidthPx(viewportWidth: number): number {
  return defaultOpenPanelWidthPx(viewportWidth);
}

/**
 * Cap a requested panel width so the chat column keeps PANEL_CHAT_MIN_WIDTH_PX.
 * `bodyWidth` is the panel's flex container — the window minus the sidebar — so the
 * sidebar width does not eat into the chat floor.
 */
export function capPanelWidthPx(
  width: number,
  bodyWidth: number,
  minWidthPx = PANEL_OPEN_WIDTH_MIN_PX,
): number {
  const bodyLimit = Math.max(minWidthPx, bodyWidth - PANEL_CHAT_MIN_WIDTH_PX);
  return Math.round(Math.min(width, bodyLimit));
}

/* ------------------------------------------------- bottom drawer (Git window) */

/** Default drawer height when it first pops up. */
export const DRAWER_DEFAULT_HEIGHT_PX = 320;
/** Shortest usable drawer — one log row plus the tab header. */
export const DRAWER_MIN_HEIGHT_PX = 128;
/** Tallest the drawer may grow while dragging: leave a conversation strip on top. */
export const DRAWER_MAX_RATIO = 0.9;
/** Below this travel the top edge is treated as a click, not a drag. */
export const DRAWER_TOGGLE_SLOP_PX = 3;

/**
 * Clamp a drawer height against the container (`.nd-column` / body) height so it can
 * never swallow the whole conversation, and never collapse below a usable minimum.
 */
export function capDrawerHeightPx(height: number, containerHeight: number): number {
  const maxByRatio = Math.round(containerHeight * DRAWER_MAX_RATIO);
  const max = Math.max(DRAWER_MIN_HEIGHT_PX, maxByRatio);
  return Math.round(Math.min(max, Math.max(DRAWER_MIN_HEIGHT_PX, height)));
}

/** Height the drawer grows to when maximised (double-click on its top edge). */
export function maximizedDrawerHeightPx(containerHeight: number): number {
  return capDrawerHeightPx(containerHeight, containerHeight);
}
