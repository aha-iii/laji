import { applyBrowserDevScale, syncBrowserZoomFromDesktop } from "./browser-boot";

/** Mark the Vite dev tab (idempotent; zoom is applied in browser-boot). */
export function markBrowserHost(): void {
  applyBrowserDevScale();
  void syncBrowserZoomFromDesktop();
}
