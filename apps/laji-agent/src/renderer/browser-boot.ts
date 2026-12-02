/** Runs before React/CSS — browser dev tab only (not the Electron shell). */

import type { WebBridgeMeta } from "../shared/web-bridge";
import { WEB_BRIDGE_ORIGIN } from "../shared/web-bridge";

const BROWSER_ZOOM_STORAGE = "laji.browserDevZoom";
const SCALE_VAR = "--laji-browser-scale";

function isBrowserDevTab(): boolean {
  return typeof navigator !== "undefined" && !/\bElectron/i.test(navigator.userAgent);
}

function queryScaleOverride(): number | null {
  if (typeof location === "undefined") return null;
  const raw = new URLSearchParams(location.search).get("uiScale");
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1 && n <= 2) return n;
  return null;
}

function storedZoomOverride(): number | null {
  try {
    const stored = localStorage.getItem(BROWSER_ZOOM_STORAGE);
    if (stored === null || stored === "") return null;
    const n = Number(stored);
    if (Number.isFinite(n) && n >= 1 && n <= 2) return n;
    // e.g. user typed "100" meaning 100% — ignore invalid values
  } catch {
    /* private mode */
  }
  return null;
}

/** Scale factor so the :5174 browser tab matches the Electron window on the same monitor. */
export function computeBrowserDevZoom(meta?: Partial<WebBridgeMeta>): number {
  const fromQuery = queryScaleOverride();
  if (fromQuery !== null) return fromQuery;
  const override = storedZoomOverride();
  if (override !== null) return override;

  const display = meta?.displayScale ?? window.devicePixelRatio ?? 1;
  const renderer = meta?.rendererZoom ?? 1;
  const matched = display * renderer;
  const boosted = matched > 1.05 ? matched * 1.12 : 1.4;
  return Math.min(2, Math.max(1.4, boosted));
}

export function applyBrowserDevScale(scale?: number): void {
  if (!isBrowserDevTab()) return;
  const html = document.documentElement;
  html.dataset.host = "browser";
  const z = scale ?? computeBrowserDevZoom();
  html.style.setProperty(SCALE_VAR, String(z));
  html.style.removeProperty("zoom");
}

export async function syncBrowserZoomFromDesktop(): Promise<void> {
  if (!isBrowserDevTab()) return;
  try {
    const res = await fetch(`${WEB_BRIDGE_ORIGIN}/meta`, { cache: "no-store" });
    if (!res.ok) return;
    const body = (await res.json()) as WebBridgeMeta;
    applyBrowserDevScale(computeBrowserDevZoom(body));
  } catch {
    /* desktop not running yet */
  }
}

if (isBrowserDevTab()) {
  applyBrowserDevScale();
  void syncBrowserZoomFromDesktop();
}
