// Display-relative selection math for the screenshot overlay.
// Physical pixels (Win32) are converted by the caller; this module stays free of Electron.

export interface PxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface DipPoint {
  x: number;
  y: number;
}

/** Axis-aligned box. For a display, x/y are screen DIP; for a selection they are display-relative DIP. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Map a physical screen rect to DIP using the two corners (per-monitor DPI can differ). */
export function physicalToDipBox(rect: PxRect, toDip: (x: number, y: number) => DipPoint): Box {
  const a = toDip(rect.left, rect.top);
  const b = toDip(rect.right, rect.bottom);
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

/**
 * Intersect `box` with `display` (both in screen DIP) and return the overlap
 * in display-local coordinates. Null when the overlap is smaller than 8 DIP.
 */
export function clipToDisplay(box: Box, display: Box): Box | null {
  const x1 = Math.max(box.x, display.x);
  const y1 = Math.max(box.y, display.y);
  const x2 = Math.min(box.x + box.w, display.x + display.w);
  const y2 = Math.min(box.y + box.h, display.y + display.h);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w < 8 || h < 8) return null;
  return { x: x1 - display.x, y: y1 - display.y, w, h };
}
