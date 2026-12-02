// Dev-only loopback between a browser tab (Vite on 5174) and the desktop host.
// The renderer speaks this protocol only when Electron did not inject `window.nerve`.
// The server binds 127.0.0.1 and is started solely while `VITE_DEV_SERVER_URL` is set.

import type { PlatformName } from "./desktop-messages";

/** Loopback host. Never `0.0.0.0` — the bridge can read the workspace and call the daemon. */
export const WEB_BRIDGE_HOST = "127.0.0.1";

/** Fixed port next to the Vite dev server (`5174`). */
export const WEB_BRIDGE_PORT = 5175;

export const WEB_BRIDGE_ORIGIN = `http://${WEB_BRIDGE_HOST}:${WEB_BRIDGE_PORT}`;

export interface WebBridgeMeta {
  platform: PlatformName;
  /** Primary display scale factor from the desktop host (matches Windows display %). */
  displayScale: number;
  /** Electron webContents zoom (View menu). */
  rendererZoom: number;
}

export type WebBridgeFrame =
  | { channel: "session"; payload: unknown }
  | { channel: "desktop"; payload: unknown };
